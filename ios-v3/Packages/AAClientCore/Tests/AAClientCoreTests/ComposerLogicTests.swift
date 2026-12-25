import Foundation
import MeshCall
import Testing
@testable import AAClientCore

@Suite("ComposerLogic & SessionExportBuilder")
struct ComposerLogicTests {
    private func makeSelection(
        id: String,
        role: String,
        kind: String = "single",
        placement: String? = nil,
        value: JSONValue? = nil,
        options: [AAPSelectionOption]? = nil
    ) -> AAPSelection {
        AAPSelection(
            id: id,
            kind: kind,
            role: role,
            label: id,
            placement: placement,
            tone: nil,
            disabled: nil,
            disabledReason: nil,
            value: value,
            values: nil,
            options: options,
            ext: nil
        )
    }

    @Test("Partitions model, thought, permission mode, and non-toggle before toggle rest")
    func selectionPartition() {
        let model = makeSelection(
            id: "model",
            role: "model",
            value: .string("opus-4.6"),
            options: [
                AAPSelectionOption(value: "opus-4.6", label: "Claude Opus 4.6 (recommended)", shortLabel: nil, description: nil, group: "Anthropic", tone: nil, badges: nil),
            ]
        )
        let thought = makeSelection(
            id: "effort",
            role: "thought_level",
            value: .string("high"),
            options: [
                AAPSelectionOption(value: "high", label: "高", shortLabel: "高", description: nil, group: nil, tone: nil, badges: nil),
            ]
        )
        let mode = makeSelection(
            id: "permission",
            role: "permission",
            value: .string("bypassPermissions"),
            options: [
                AAPSelectionOption(value: "bypassPermissions", label: "全部自动", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
            ]
        )
        let toggle = makeSelection(id: "plan_toggle", role: "other", kind: "toggle", value: .bool(true))
        let extra = makeSelection(
            id: "agent_mode",
            role: "mode",
            placement: "overflow",
            value: .string("chat"),
            options: [
                AAPSelectionOption(value: "chat", label: "对话", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
                AAPSelectionOption(value: "code", label: "编程", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
            ]
        )

        let p = ComposerSelectionPartition.partition([toggle, mode, extra, thought, model])
        #expect(p.model?.id == "model")
        #expect(p.thought?.id == "effort")
        #expect(p.mode?.id == "permission")
        #expect(p.rest.map(\.id) == ["agent_mode", "plan_toggle"])
        #expect(p.navModelPillLabel == "Claude Opus 4.6")
        #expect(p.composerModelParts(agentLabel: "Claude Code")?.model == "Claude Opus 4.6")
        #expect(p.composerModelParts(agentLabel: "Claude Code")?.thought == "高")
        #expect(p.activeModeLevel == ComposerModeLevel.all)
        #expect(p.activeModeLevel?.isElevatedWarning == true)

        // Thought level "default" must be omitted from the chip label (1:1 with Web v3).
        let defaultThought = makeSelection(
            id: "effort",
            role: "thought_level",
            value: .string("default"),
            options: [
                AAPSelectionOption(value: "default", label: "默认", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
                AAPSelectionOption(value: "high", label: "高", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
            ]
        )
        let pDefault = ComposerSelectionPartition.partition([model, defaultThought])
        #expect(pDefault.composerModelParts(agentLabel: "Claude Code")?.thought == nil)
    }

    @Test("ComposerSelectionDiff applies saved picks and computes changedPicks 1:1 with Web v3")
    func selectionDiffAndPicks() {
        let baseline = [
            makeSelection(
                id: "model",
                role: "model",
                value: .string("m1"),
                options: [
                    AAPSelectionOption(value: "m1", label: "Model 1", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
                    AAPSelectionOption(value: "m2", label: "Model 2", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
                ]
            ),
            makeSelection(id: "plan_mode", role: "other", kind: "toggle", value: .bool(false)),
        ]
        let picks: [String: JSONValue] = [
            "model": .string("m2"),
            "stale": .string("ignored"),
        ]
        let shown = ComposerSelectionDiff.withPicks(baseline, picks: picks)
        #expect(shown[0].stringValue == "m2")
        #expect(shown[1].boolValue == false)

        let changed = ComposerSelectionDiff.changedPicks(baseline: baseline, shown: shown, explicitPicks: picks)
        #expect(changed == ["model": .string("m2")])
    }

    @Test("Chip layout solver folds permission icon before model pill")
    func chipLayoutPriority() {
        let wide = ComposerChipLayoutSolver.resolve(
            availableWidth: 260,
            hasModel: true,
            modelFullWidth: 130,
            hasMode: true,
            modeFullWidth: 100
        )
        #expect(wide == ComposerChipLayoutResult(compactModel: false, compactMode: false))

        let medium = ComposerChipLayoutSolver.resolve(
            availableWidth: 170,
            hasModel: true,
            modelFullWidth: 130,
            hasMode: true,
            modeFullWidth: 100
        )
        #expect(medium == ComposerChipLayoutResult(compactModel: false, compactMode: true))

        let narrow = ComposerChipLayoutSolver.resolve(
            availableWidth: 120,
            hasModel: true,
            modelFullWidth: 130,
            hasMode: true,
            modeFullWidth: 100
        )
        #expect(narrow == ComposerChipLayoutResult(compactModel: true, compactMode: true))

        let alwaysFoldPermission = ComposerChipLayoutSolver.resolve(
            availableWidth: 320,
            hasModel: true,
            modelFullWidth: 140,
            hasMode: true,
            modeFullWidth: 100,
            alwaysCompactMode: true
        )
        #expect(alwaysFoldPermission == ComposerChipLayoutResult(compactModel: false, compactMode: true))
    }

    @Test("SlashCommandMatcher detects active query, filters enabled commands, and parses submissions")
    func slashCommands() {
        let commands = [
            AAPCommand(id: "compact", name: "compact", title: "压缩上下文", description: "精简历史", source: nil, execution: "action", disabled: nil, disabledReason: nil),
            AAPCommand(id: "review", name: "review", title: "代码审查", description: "检查改动", source: nil, execution: "turn", disabled: nil, disabledReason: nil),
            AAPCommand(id: "disabled", name: "secret", title: nil, description: nil, source: nil, execution: "action", disabled: true, disabledReason: "unsupported"),
        ]

        #expect(SlashCommandMatcher.activeQuery(in: "/") == "")
        #expect(SlashCommandMatcher.activeQuery(in: "/com") == "com")
        #expect(SlashCommandMatcher.activeQuery(in: "/git:commit") == "git:commit")
        #expect(SlashCommandMatcher.activeQuery(in: "/Users/foo") == nil)
        #expect(SlashCommandMatcher.activeQuery(in: "/compact now") == nil)
        #expect(SlashCommandMatcher.activeQuery(in: "hello /compact") == nil)

        #expect(SlashCommandMatcher.filter(commands, query: "com").map(\.id) == ["compact"])
        #expect(SlashCommandMatcher.filter(commands, query: "").map(\.id) == ["compact", "review"])

        let parsed = SlashCommandMatcher.parseSubmission("/compact keep summary", commands: commands)
        #expect(parsed?.command.id == "compact")
        #expect(parsed?.args == "keep summary")
        #expect(SlashCommandMatcher.parseSubmission("/secret", commands: commands) == nil)
    }

    @Test("DraftStore persists and clears drafts per session key")
    func draftStoreRoundTrip() {
        let suiteName = "aa.v3.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = ComposerDraftStore(defaults: defaults)
        let key = ComposerDraftStore.sessionKey(deviceID: "dev1", sessionID: "sess1")
        #expect(store.load(for: key) == "")

        store.save("检查底部安全区", for: key)
        #expect(store.load(for: key) == "检查底部安全区")

        store.save("   \n ", for: key)
        #expect(store.load(for: key) == "")

        store.save("keep", for: key)
        store.clear(for: key)
        #expect(store.load(for: key) == "")
    }

    @Test("Attachment inline upload boundary matches unified 10 MiB v3 contract")
    func attachmentInlineBoundary() {
        #expect(AttachmentTransferService.defaultInlineMaxBytes == 10 * 1024 * 1024)
    }

    @Test("SessionExportBuilder generates Markdown context and pretty JSON")
    func sessionExportBuilder() throws {
        let snapshot: JSONValue = .object([
            "session": .object([
                "id": .string("sess_1"),
                "title": .string("Refactor Composer"),
                "cwd": .string("/repo/app"),
                "agent": .object(["id": .string("claude")]),
            ]),
            "turns": .array([
                .object([
                    "items": .array([
                        .object([
                            "kind": .string("user_message"),
                            "parts": .array([.object(["type": .string("text"), "text": .string("Hello Agent")])]),
                        ]),
                        .object([
                            "kind": .string("assistant_message"),
                            "parts": .array([.object(["type": .string("text"), "text": .string("Sure, let's do it.")])]),
                        ]),
                    ]),
                ]),
            ]),
        ])

        let md = SessionExportBuilder.buildContextMarkdown(snapshot: snapshot, session: nil, deviceName: "Mac Studio")
        #expect(md.fileName == "Refactor_Composer-context.md")
        #expect(md.turnCount == 1)
        #expect(md.content.contains("## User"))
        #expect(md.content.contains("Hello Agent"))
        #expect(md.content.contains("## Assistant"))
        #expect(md.content.contains("Mac Studio"))

        let json = try #require(SessionExportBuilder.buildPrettyJSON(snapshot: snapshot, session: nil))
        #expect(json.content.contains("Refactor Composer"))
    }

    @Test("ComposerPlaceholderPolicy returns progressive shorter tiers starting with @/ hint")
    func composerPlaceholderTiers() {
        let tiers = ComposerPlaceholderPolicy.readyCandidates(agentLabel: "Codex")
        #expect(tiers == [
            "@ 添加上下文，/调用技能与指令",
            "@ 添加上下文，/调用指令",
            "@ 上下文，/指令",
            "Codex…",
        ])

        let blankAgent = ComposerPlaceholderPolicy.readyCandidates(agentLabel: "  ")
        #expect(blankAgent.last == "发消息…")
        // Each tier must strictly shrink in length so ViewThatFits steps down smoothly.
        for i in 0..<(tiers.count - 2) {
            #expect(tiers[i].count > tiers[i + 1].count)
        }
    }

    @Test("ComposerMessageParts places text before attachments and file refs")
    func composerMessagePartsOrder() {
        let fileRef: AAPContentPart = .fileRef(path: "/repo/README.md", label: "README.md", startLine: nil, endLine: nil)
        let attachment: AAPContentPart = .attachment(
            path: "/Users/dev/.agents-anywhere/attachments/img.png",
            mediaType: "image/png",
            name: "img.png",
            sizeBytes: 2048
        )

        let combined = ComposerMessageParts.build(text: "请帮我看看这张图", attachments: [fileRef, attachment])
        #expect(combined == [.text("请帮我看看这张图"), fileRef, attachment])

        let attachmentsOnly = ComposerMessageParts.build(text: "", attachments: [attachment])
        #expect(attachmentsOnly == [attachment])

        let textOnly = ComposerMessageParts.build(text: "Hello", attachments: [])
        #expect(textOnly == [.text("Hello")])

        let empty = ComposerMessageParts.build(text: "", attachments: [])
        #expect(empty.isEmpty)
    }

    @Test("cleanModelName strips gateway/provider prefixes and recommended suffixes while keeping human labels")
    func cleanModelNameNormalizesDisplayNames() {
        #expect(ComposerSelectionPartition.cleanModelName("Claude Opus 5.5 (recommended)") == "Claude Opus 5.5")
        #expect(ComposerSelectionPartition.cleanModelName("GPT-6.3 Astra (latest)") == "GPT-6.3 Astra")
        #expect(ComposerSelectionPartition.cleanModelName("Claude Opus 5.5 · routing group") == "Claude Opus 5.5")
        #expect(ComposerSelectionPartition.cleanModelName("aa-tokens-anywhere/claude-opus-5-5") == "claude-opus-5-5")
        #expect(ComposerSelectionPartition.cleanModelName("aa-tokens-anywhere~MiniMax-M4") == "MiniMax-M4")
        #expect(ComposerSelectionPartition.cleanModelName("aa-tokens-anywhere/auto/gpt-5") == "gpt-5")
        #expect(ComposerSelectionPartition.cleanModelName("aa-tokens-anywhere/openai/gpt-5") == "openai/gpt-5")
        #expect(ComposerSelectionPartition.cleanModelName("custom_provider:magpie/gpt-6.3-astra") == "gpt-6.3-astra")
        #expect(ComposerSelectionPartition.cleanModelName("magpie/gemini-4-carbon") == "gemini-4-carbon")
        #expect(ComposerSelectionPartition.cleanModelName("Claude Opus 5.5") == "Claude Opus 5.5")
    }

    @Test("ComposerModeLevel honors AAP tone and distinguishes elevated vs neutral modes")
    func modeLevelRespectsToneAndKnownModes() {
        // Explicit neutral tone (e.g. WorkBuddy standard mode with value "bypassPermissions") must NOT warn.
        #expect(ComposerModeLevel.resolve(value: "bypassPermissions", tone: "default") == .auto)
        #expect(ComposerModeLevel.isElevatedWarning(value: "bypassPermissions", choiceTone: "default") == false)
        // Explicit warning/danger tone overrides otherwise neutral value.
        #expect(ComposerModeLevel.resolve(value: "custom-fast", tone: "warning") == .auto)
        #expect(ComposerModeLevel.resolve(value: "custom-fast", tone: "danger") == .all)
        #expect(ComposerModeLevel.isElevatedWarning(value: "custom-fast", choiceTone: "warning") == true)
        #expect(ComposerModeLevel.isElevatedWarning(value: "custom-fast", choiceTone: "danger") == true)
        // Antigravity request-review maps to ask (non-warning); Claude dontAsk with warning tone maps to auto (warning).
        #expect(ComposerModeLevel.resolve(value: "request-review", tone: nil) == .ask)
        #expect(ComposerModeLevel.isElevatedWarning(value: "request-review") == false)
        #expect(ComposerModeLevel.resolve(value: "dontAsk", tone: "warning") == .auto)
        #expect(ComposerModeLevel.isElevatedWarning(value: "dontAsk", choiceTone: "warning") == true)

        let neutralBypass = AAPSelection(
            id: "mode",
            kind: "single",
            role: "permission",
            label: "权限",
            placement: nil,
            tone: nil,
            disabled: nil,
            disabledReason: nil,
            value: .string("bypassPermissions"),
            values: nil,
            options: [
                AAPSelectionOption(value: "bypassPermissions", label: "标准模式", shortLabel: nil, description: nil, group: nil, tone: "default", badges: nil),
            ],
            ext: nil
        )
        #expect(ComposerSelectionPartition.isModeWarning(neutralBypass) == false)
    }

    @Test("applyDraftPick clears dependent effort on model change and respects disabled/empty-string options")
    func draftPickCascadeAndValidation() {
        let model = makeSelection(
            id: "model",
            role: "model",
            value: .string("m1"),
            options: [
                AAPSelectionOption(value: "m1", label: "Model 1", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
                AAPSelectionOption(value: "m2", label: "Model 2", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
            ]
        )
        let effort = makeSelection(
            id: "effort",
            role: "thought_level",
            value: .string("high"),
            options: [
                AAPSelectionOption(value: "", label: "默认", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
                AAPSelectionOption(value: "high", label: "高", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
            ]
        )
        let locked = AAPSelection(
            id: "mode",
            kind: "single",
            role: "permission",
            label: "权限",
            placement: nil,
            tone: nil,
            disabled: true,
            disabledReason: "locked",
            value: .string("ask"),
            values: nil,
            options: [
                AAPSelectionOption(value: "ask", label: "询问", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
                AAPSelectionOption(value: "auto", label: "自动", shortLabel: nil, description: nil, group: nil, tone: nil, badges: nil),
            ],
            ext: nil
        )
        let selections = [model, effort, locked]

        // Picking "" (a valid empty-string option) is preserved.
        let pickedEmpty = ComposerSelectionDiff.applyDraftPick(
            [:],
            id: "effort",
            value: .string(""),
            selections: selections
        )
        #expect(pickedEmpty["effort"] == .string(""))
        let shownEmpty = ComposerSelectionDiff.withPicks(selections, picks: pickedEmpty)
        #expect(shownEmpty[1].stringValue == "")
        let changedEmpty = ComposerSelectionDiff.changedPicks(baseline: selections, shown: shownEmpty, explicitPicks: pickedEmpty)
        #expect(changedEmpty == ["effort": .string("")])

        // Changing model drops dependent effort pick.
        let pickedModel = ComposerSelectionDiff.applyDraftPick(
            ["effort": .string("high"), "mode": .string("auto")],
            id: "model",
            value: .string("m2"),
            selections: selections
        )
        #expect(pickedModel["model"] == .string("m2"))
        #expect(pickedModel["effort"] == nil)

        // Disabled selection is ignored by withPicks, changedPicks, and pruneDraftPicks.
        let shownLocked = ComposerSelectionDiff.withPicks(selections, picks: ["mode": .string("auto")])
        #expect(shownLocked[2].stringValue == "ask")
        let pruned = ComposerSelectionDiff.pruneDraftPicks(["mode": .string("auto"), "model": .string("m2")], against: selections)
        #expect(pruned == ["model": .string("m2")])

        // Empty model label falls back to localized default rather than duplicating the row title.
        let emptyModel = makeSelection(id: "model", role: "model", value: .string(""), options: [])
        #expect(ComposerSelectionPartition.displayLabel(for: emptyModel) == "默认模型")
    }
}
