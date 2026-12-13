// 1:1 Swift parity tests for `web-v3/tests/composer-mentions.test.ts` plus candidate ranking & draft store coverage.

import Foundation
import Testing
@testable import AAClientCore

@Suite("ComposerMentions (Web v3 1:1 parity)")
struct ComposerMentionsTests {
    private static let sampleSession = ComposerMention.session(
        sessionId: "antigravity:abc-123",
        label: "修复自动更新",
        agent: "antigravity",
        agentName: "Antigravity",
        cwd: "/Users/me/Agents-Anywhere",
        deviceId: "mac",
        deviceName: "MacBook Pro",
        deviceColor: "blue"
    )

    private static let sampleProject = ComposerMention.project(
        cwd: "C:\\code\\dsh-desktop",
        label: "dsh-desktop",
        deviceId: "win",
        deviceName: "HUAWEI-MateBook-Pro",
        deviceColor: "emerald"
    )

    private static let sampleLocalProject = ComposerMention.project(
        cwd: "/Users/me/Agents-Anywhere",
        label: "Agents-Anywhere",
        deviceId: "mac",
        deviceName: "MacBook Pro"
    )

    private static let sampleAgent = ComposerMention.agent(
        agentId: "codex",
        agentName: "Codex",
        label: "Codex · HUAWEI-MateBook-Pro",
        deviceId: "win",
        deviceName: "HUAWEI-MateBook-Pro"
    )

    private static let sampleDevice = ComposerMention.device(
        deviceId: "win",
        deviceName: "HUAWEI-MateBook-Pro",
        platform: "windows",
        presence: "online"
    )

    private static let sampleFileLocal = ComposerMention.file(
        path: "/Users/me/Agents-Anywhere/web-v3/composer.tsx",
        label: "composer.tsx",
        deviceId: "mac",
        deviceName: "MacBook Pro"
    )

    private static let sampleFileRemote = ComposerMention.file(
        path: "C:\\My Projects\\README.md",
        label: "README.md",
        deviceId: "win",
        deviceName: "HUAWEI-MateBook-Pro"
    )

    private static let sampleEncryptedDevice = ComposerMention.device(
        deviceId: "secret-mac",
        deviceName: "Secret Mac",
        deviceEncrypted: true,
        presence: "online"
    )

    @Test("detectAtTrigger matches bare @, whitespace, CJK, punctuation and ignores emails & whitespace")
    func detectAtTriggerParity() {
        #expect(ComposerMentions.detectAtTrigger("@") == AtTriggerMatch(start: 0, end: 1, query: ""))
        #expect(ComposerMentions.detectAtTrigger("hello @comp") == AtTriggerMatch(start: 6, end: 11, query: "comp"))
        #expect(ComposerMentions.detectAtTrigger("请参考@会话") == AtTriggerMatch(start: 3, end: 6, query: "会话"))
        #expect(ComposerMentions.detectAtTrigger("check (@src/app.tsx") == AtTriggerMatch(start: 7, end: 19, query: "src/app.tsx"))

        #expect(ComposerMentions.detectAtTrigger("email user@example.com") == nil)
        #expect(ComposerMentions.detectAtTrigger("a.b+1@foo") == nil)
        #expect(ComposerMentions.detectAtTrigger("@foo bar") == nil)
        #expect(ComposerMentions.detectAtTrigger("plain text without at") == nil)
        #expect(ComposerMentions.detectAtTrigger("@" + String(repeating: "a", count: 81)) == nil)
    }

    @Test("Draft serialization stays byte-compatible for plain text and round-trips structured mentions")
    func draftSerializationParity() {
        let plain: [ComposerSegment] = [.text("Hello world")]
        let encodedPlain = ComposerMentions.encodeComposerDraft(plain)
        #expect(encodedPlain == "Hello world")
        #expect(ComposerMentions.decodeComposerDraft(encodedPlain) == plain)
        #expect(ComposerMentions.decodeComposerDraft("") == [])

        let segs: [ComposerSegment] = [
            .text("请参考 "),
            .mention(Self.sampleSession),
            .text(" 修改 "),
            .text(""),
            .mention(Self.sampleFileLocal),
        ]
        let encoded = ComposerMentions.encodeComposerDraft(segs)
        #expect(encoded.hasPrefix("{\"__aaComposerDraft\":1,"))
        let decoded = ComposerMentions.decodeComposerDraft(encoded)
        #expect(decoded == ComposerMentions.normalizeSegments(segs))
        #expect(ComposerMentions.hasMentions(decoded) == true)
        #expect(ComposerMentions.hasComposerContent([.mention(Self.sampleDevice)]) == true)
        #expect(ComposerMentions.hasComposerContent([.text("   ")]) == false)
        #expect(ComposerMentions.segmentsEqual(decoded, ComposerMentions.normalizeSegments(segs)) == true)

        let appended = ComposerMentions.appendTextToSegments([.mention(Self.sampleFileLocal)], "再补充一点")
        #expect(appended == [.mention(Self.sampleFileLocal), .text("\n再补充一点")])
    }

    @Test("compileComposerPrompt leaves zero-mention prompts unchanged and expands all 5 kinds with deduplicated orches CLI guidance")
    func compileComposerPromptAllKindsParity() {
        let plain = ComposerMentions.compileComposerPrompt(
            [.text("  just plain text  ")],
            context: CompilePromptContext(currentDeviceId: "mac", locale: "zh-CN")
        )
        #expect(plain == "just plain text")

        let segments: [ComposerSegment] = [
            .text("请参考"),
            .mention(Self.sampleSession),
            .text("和"),
            .mention(Self.sampleProject),
            .text("，修改"),
            .mention(Self.sampleFileLocal),
            .text("以及"),
            .mention(Self.sampleFileRemote),
            .text("，必要时让"),
            .mention(Self.sampleAgent),
            .text("在"),
            .mention(Self.sampleDevice),
            .text("上复核"),
            .mention(Self.sampleSession),
        ]

        let compiled = ComposerMentions.compileComposerPrompt(
            segments,
            context: CompilePromptContext(currentDeviceId: "mac", locale: "zh-CN")
        )

        #expect(compiled.contains("「修复自动更新」(`session:antigravity:abc-123`, Antigravity @ MacBook Pro)"))
        #expect(compiled.contains("dsh-desktop (`C:\\code\\dsh-desktop`, HUAWEI-MateBook-Pro)"))
        #expect(compiled.contains("`/Users/me/Agents-Anywhere/web-v3/composer.tsx`"))
        #expect(compiled.contains("`C:\\My Projects\\README.md` (HUAWEI-MateBook-Pro)"))
        #expect(compiled.contains("Codex (`codex` @ HUAWEI-MateBook-Pro)"))
        #expect(compiled.contains("HUAWEI-MateBook-Pro (`device:win`)"))

        #expect(compiled.contains("orches sessions read mac antigravity:abc-123 --max-turns 6"))
        #expect(compiled.contains("orches sessions send mac antigravity:abc-123 \"<message>\" --delivery auto --wait"))
        #expect(compiled.contains("orches files ls win \"C:\\\\code\\\\dsh-desktop\""))
        #expect(compiled.contains("orches files read mac \"/Users/me/Agents-Anywhere/web-v3/composer.tsx\""))
        #expect(compiled.contains("orches files read win \"C:\\\\My Projects\\\\README.md\""))
        #expect(compiled.contains("orches sessions create win codex -C \"<cwd>\" -p \"<prompt>\" --wait"))
        #expect(compiled.contains("orches projects win"))
        #expect(compiled.contains("当前设备可直接读取本地路径"))

        let occurrences = compiled.components(separatedBy: "orches sessions read mac antigravity:abc-123").count - 1
        #expect(occurrences == 1)
    }

    @Test("compileComposerPrompt notes E2EE exclusion and supports Orches assistant MCP guidance")
    func compileComposerPromptEncryptedAndOrches() {
        let encryptedCompiled = ComposerMentions.compileComposerPrompt(
            [.text("Check "), .mention(Self.sampleEncryptedDevice)],
            context: CompilePromptContext(currentDeviceId: "mac", locale: "en")
        )
        #expect(encryptedCompiled.contains("Secret Mac (`device:secret-mac`)"))
        #expect(encryptedCompiled.contains("End-to-end encrypted device (excluded from cloud `orches` MCP)"))
        #expect(!encryptedCompiled.contains("orches projects secret-mac"))

        let orchesCompiled = ComposerMentions.compileComposerPrompt(
            [.text("Inspect "), .mention(Self.sampleLocalProject)],
            context: CompilePromptContext(isOrchesAssistant: true, locale: "en")
        )
        #expect(orchesCompiled.contains("Agents Anywhere tools"))
        #expect(orchesCompiled.contains("`list_files` / `search_files` / `run_shell`"))
    }

    @Test("MentionCandidateBuilder excludes self session, boosts current device, and formats relative paths")
    func candidateBuilderRankingAndSelfExclusion() {
        let mac = ListDevicesResponseDeviceRecord(
            id: "mac",
            name: "MacBook",
            color: "rose",
            platform: "darwin",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-13T10:00:00Z"
        )
        let win = ListDevicesResponseDeviceRecord(
            id: "win",
            name: "MateBook",
            color: "blue",
            platform: "windows",
            connectorVersion: "3.0.0",
            modeHint: "encrypted",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-13T10:00:00Z"
        )
        let selfSession = MergedSessionItem(
            id: "s-self",
            title: "Current chat",
            agent: "codex",
            deviceID: "mac",
            cwd: "/Users/me/repo",
            state: "idle",
            updatedAt: "2026-12-13T10:00:00Z"
        )
        let otherSession = MergedSessionItem(
            id: "s-other",
            title: "Refactor auth",
            agent: "claude",
            deviceID: "mac",
            cwd: "/Users/me/repo",
            state: "idle",
            updatedAt: "2026-12-13T09:50:00Z"
        )
        let sections = MentionCandidateBuilder.buildSections(
            query: "",
            category: .all,
            context: MentionContextInfo(deviceID: "mac", cwd: "/Users/me/repo", sessionID: "s-self"),
            devices: [win, mac],
            deviceColors: ["mac": "rose", "win": "blue"],
            encryptedDeviceIDs: ["win"],
            sessions: [selfSession, otherSession],
            projectsByDevice: [:],
            agentsByDevice: ["mac": [MentionAgentDescriptor(id: "codex", name: "Codex")]],
            fileEntries: [
                MentionFileEntry(name: "README.md", path: "/Users/me/repo/README.md", isDir: false, size: 1024)
            ],
            activeFileDevice: mac,
            effectiveFileCwd: "/Users/me/repo",
            agentDisplayName: { id, fallback in fallback ?? id }
        )

        let sessionItems = sections.first(where: { $0.kind == .session })?.items ?? []
        #expect(sessionItems.count == 1)
        #expect(sessionItems.first?.mention.sessionId == "s-other")

        let deviceItems = sections.first(where: { $0.kind == .device })?.items ?? []
        // Current online device `mac` ranks ahead of `win` due to +0.25 context boost.
        #expect(deviceItems.first?.mention.deviceId == "mac")
        #expect(deviceItems.last?.mention.deviceEncrypted == true)
        #expect(deviceItems.last?.meta == "在线 · 端到端加密")

        let fileItems = sections.first(where: { $0.kind == .file })?.items ?? []
        #expect(fileItems.first?.meta == "README.md")
        #expect(MentionCandidateBuilder.relativeToRoot(fullPath: "/Users/me/repo/src/a.ts", root: "/Users/me/repo") == "src/a.ts")
        #expect(MentionCandidateBuilder.tildePath("/Users/me/repo/src/a.ts") == "~/repo/src/a.ts")
    }
}
