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

    @Test("AAPChecklistLogic selects primary todo slot, parses progress, and hides when idle or all completed")
    func checklistLogicParity() {
        let older = AAPSlotSummary(id: "plan_check", kind: "checklist", status: "running", updatedAt: "2026-12-12T01:00:00Z")
        let todos = AAPSlotSummary(
            id: "todos",
            kind: "checklist",
            status: "running",
            summary: "1/3",
            updatedAt: "2026-12-12T00:00:00Z",
            ext: [
                "aap/checklist_done": .int(2),
                "aap/checklist_total": .int(5),
                "aap/checklist_active": .string("实现待办事项胶囊"),
            ]
        )
        let primary = AAPChecklistLogic.selectPrimarySlot(from: [older, todos])
        #expect(primary?.id == "todos")

        let extProgress = AAPChecklistLogic.readProgress(slot: todos, entries: nil)
        #expect(extProgress.done == 2)
        #expect(extProgress.total == 5)
        #expect(extProgress.hasInProgress == true)
        #expect(extProgress.activeText == "实现待办事项胶囊")
        #expect(AAPChecklistLogic.shouldDisplayPill(sessionRunning: true, slot: todos, progress: extProgress) == true)
        #expect(AAPChecklistLogic.shouldDisplayPill(sessionRunning: false, slot: todos, progress: extProgress) == false)

        let allDoneEntries = [
            AAPChecklistEntry(id: "1", text: "A", status: "completed"),
            AAPChecklistEntry(id: "2", text: "B", status: "skipped"),
        ]
        let doneProgress = AAPChecklistLogic.readProgress(slot: todos, entries: allDoneEntries)
        #expect(AAPChecklistLogic.isAllCompleted(progress: doneProgress, entries: allDoneEntries) == true)
        #expect(AAPChecklistLogic.shouldDisplayPill(sessionRunning: true, slot: todos, progress: doneProgress, entries: allDoneEntries) == false)
    }

    @Test("A running checklist with unknown counts is expandable, an empty one is hidden")
    func checklistUnknownAndEmpty() {
        func visible(_ slot: AAPSlotSummary, entries: [AAPChecklistEntry]? = nil) -> Bool {
            AAPChecklistLogic.shouldDisplayPill(
                sessionRunning: true, slot: slot,
                progress: AAPChecklistLogic.readProgress(slot: slot, entries: entries), entries: entries
            )
        }
        var slot = AAPSlotSummary(id: "todos", kind: "checklist", status: "running")
        #expect(visible(slot))
        slot.summary = "Preparing"
        #expect(visible(slot))
        #expect(!visible(slot, entries: []))
        slot.status = "ready"
        #expect(!visible(slot))
        slot.status = "running"
        slot.summary = "0 / 0"
        #expect(!visible(slot))
        slot.summary = "0 / 3"
        #expect(visible(slot))
        slot.ext = ["aap/checklist_total": .int(0)]
        #expect(!visible(slot))
        slot.ext = ["aap/checklist_total": .double(0), "aap/checklist_done": .int(0)]
        #expect(!visible(slot))
        #expect(visible(slot, entries: [AAPChecklistEntry(id: "1", text: "Build", status: "pending")]))
    }

    @Test("An empty snapshot only hides its own checklist until the summary changes")
    func checklistSnapshotFreshness() throws {
        let slot = AAPSlotSummary(id: "todos", kind: "checklist", updatedAt: "2026-12-12T00:00:00Z")
        let raw: JSONValue = .object([
            "kind": .string("checklist"),
            "slot": .object(["id": .string(slot.id), "updated_at": .string(slot.updatedAt)]),
            "entries": .array([]),
        ])
        for event in [raw, .object(["type": .string("slot_snapshot"), "snapshot": raw])] {
            let snapshot = try #require(AAPChecklistSnapshot(event, for: slot))
            #expect(snapshot.entries(for: slot) == [])
            var next = slot
            next.id = "other"
            #expect(snapshot.entries(for: next) == nil)
            next = slot
            next.updatedAt = "2026-12-12T00:00:01Z"
            next.summary = "0/2"
            #expect(snapshot.entries(for: next) == nil)
            let progress = AAPChecklistLogic.readProgress(slot: next, entries: snapshot.entries(for: next))
            #expect(progress.total == 2)
            #expect(AAPChecklistLogic.shouldDisplayPill(sessionRunning: true, slot: next, progress: progress))
        }
    }

    @Test("BridgeFoundationCodec converts NSNumber booleans, ints, doubles, arrays, and dicts without double JSON")
    func foundationCodecZeroDoubleSerialization() {
        let raw: [String: Any] = [
            "v": NSNumber(value: 3),
            "type": "scroll_state",
            "at_bottom": NSNumber(value: true),
            "flag_false": NSNumber(value: false),
            "zero_int": NSNumber(value: 0),
            "distance": NSNumber(value: 42.5),
            "empty": NSNull(),
            "tags": ["a", NSNumber(value: 7)],
        ]
        let converted = BridgeFoundationCodec.toJSONValue(raw)
        #expect(converted?["v"] == .int(3))
        #expect(converted?["at_bottom"] == .bool(true))
        #expect(converted?["flag_false"] == .bool(false))
        #expect(converted?["zero_int"] == .int(0))
        #expect(converted?["distance"] == .double(42.5))
        #expect(converted?["empty"] == .null)
        #expect(converted?["tags"] == .array([.string("a"), .int(7)]))
    }

    @Test("BridgeOutboundQueue coalesces duplicate chrome state via Last-Write-Wins and classifies heavy envelopes")
    func outboundQueueCoalescingAndHeavyClassification() {
        let queue = BridgeOutboundQueue()
        queue.enqueue(.chromeTheme(BridgeTheme(scheme: "light", insets: BridgeInsets(top: 44, bottom: 80))))
        queue.enqueue(.chromeLocale("en"))
        queue.enqueue(.chromeTheme(BridgeTheme(scheme: "dark", insets: BridgeInsets(top: 59, bottom: 120))))
        queue.enqueue(.chromeLocale("zh-CN"))
        queue.enqueue(.scroll(to: "bottom"))

        let drained = queue.markReady()
        #expect(drained?["type"]?.stringValue == "batch")
        let messages = drained?["messages"]?.arrayValue ?? []
        #expect(messages.count == 3)
        #expect(messages[0]["type"]?.stringValue == "chrome.theme")
        #expect(messages[0]["scheme"]?.stringValue == "dark")
        #expect(messages[1]["type"]?.stringValue == "chrome.locale")
        #expect(messages[1]["locale"]?.stringValue == "zh-CN")
        #expect(messages[2]["type"]?.stringValue == "scroll")
        #expect(BridgeOutboundQueue.isHeavyEnvelope(drained!) == false)

        let snapEnvelope = NativeToWebMessage.aapSnapshot(deviceID: "d1", sessionID: "s1", snapshot: .object([:])).toJSONValue()
        #expect(BridgeOutboundQueue.isHeavyEnvelope(snapEnvelope) == true)

        let blobHttp = NativeToWebMessage.httpResponse(
            reqID: "r1",
            status: 200,
            headers: ["content-type": "application/json"],
            bodyBase64: "",
            bodyBlobURL: "aa-app://blob/abc",
            error: nil
        ).toJSONValue()
        #expect(blobHttp["body_blob_url"]?.stringValue == "aa-app://blob/abc")
        #expect(BridgeOutboundQueue.isHeavyEnvelope(blobHttp) == true)
    }

    @Test("text_input answers encode as bare JSON strings per AAP v0.1 spec for legacy adapter compatibility")
    func textInputPayloadUsesBareString() {
        #expect(InteractionTextInputPayload.encode("  use git status instead  ") == .string("use git status instead"))
        #expect(InteractionTextInputPayload.encode("   \n\t ") == nil)
        #expect(InteractionTextInputPayload.encode("") == nil)
    }

    @Test("InteractionActionLocalizer localizes standard English adapter actions while preserving custom and English mode")
    func actionLocalizerCoversStandardAdapters() {
        #expect(InteractionActionLocalizer.localizedLabel("Allow", preferChinese: true) == "允许")
        #expect(InteractionActionLocalizer.localizedLabel("Deny", preferChinese: true) == "拒绝")
        #expect(InteractionActionLocalizer.localizedLabel("Allow for this session", preferChinese: true) == "本次会话始终允许")
        #expect(InteractionActionLocalizer.localizedLabel("Always allow Bash(git status)", preferChinese: true) == "始终允许 Bash(git status)")
        #expect(InteractionActionLocalizer.localizedLabel("Always allow in /tmp/demo", preferChinese: true) == "始终允许在 /tmp/demo 内执行")
        #expect(InteractionActionLocalizer.localizedLabel("Allow and switch to Auto-accept", preferChinese: true) == "允许并切换到 Auto-accept")
        #expect(InteractionActionLocalizer.localizedLabel("Approve, auto-accept edits", preferChinese: true) == "批准并自动应用修改")
        #expect(InteractionActionLocalizer.localizedLabel("自定义按钮", preferChinese: true) == "自定义按钮")
        #expect(InteractionActionLocalizer.localizedLabel("Allow", preferChinese: false) == "Allow")

        #expect(
            InteractionActionLocalizer.localizedPlaceholder(
                "Tell Claude what to do instead",
                fallbackLabel: "Deny with feedback",
                preferChinese: true
            ) == "告诉 Claude 怎么调整…"
        )
        #expect(
            InteractionActionLocalizer.localizedPlaceholder(
                nil,
                fallbackLabel: "Deny with feedback",
                preferChinese: true
            ) == "拒绝并说明原因"
        )
        #expect(
            InteractionActionLocalizer.localizedPlaceholder(
                "Tell Claude what to do instead",
                fallbackLabel: "Deny with feedback",
                preferChinese: false
            ) == "Tell Claude what to do instead"
        )
        #expect(InteractionActionLocalizer.localizedSubmitLabel("Send", fallback: "发送反馈", preferChinese: true) == "发送")
        #expect(InteractionActionLocalizer.localizedSubmitLabel(nil, fallback: "发送反馈", preferChinese: true) == "发送反馈")
    }
}
