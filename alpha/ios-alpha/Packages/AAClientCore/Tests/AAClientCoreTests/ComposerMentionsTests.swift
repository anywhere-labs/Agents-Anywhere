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

        #expect(compiled.contains("@[修复自动更新](#r1)"))
        #expect(compiled.contains("@[dsh-desktop](#r2)"))
        #expect(compiled.contains("@[composer.tsx](#r3)"))
        #expect(compiled.contains("@[README.md](#r4)"))
        #expect(compiled.contains("@[Codex · HUAWEI-MateBook-Pro](#r5)"))
        #expect(compiled.contains("@[HUAWEI-MateBook-Pro](#r6)"))
        #expect(compiled.contains("<aa-refs>"))
        #expect(!compiled.contains("--max-turns"))
        #expect(!compiled.contains("client_msg_id"))
        #expect(compiled.contains("orches --help"))
        #expect(compiled.components(separatedBy: "session=\"antigravity:abc-123\"").count == 2)
        let parsed = ComposerMentions.parseCompiledComposerPrompt(compiled, deviceId: "mac", deviceName: "MacBook Pro")
        #expect(parsed?.mentions.count == 6)
        #expect(parsed?.displayText == ComposerMentions.segmentsToDisplayText(segments))
    }

    @Test("compileComposerPrompt & parseCompiledComposerPrompt match shared SSOT contracts/aa-v3/composer-mentions-vectors.json")
    func sharedSSOTVectorsAllPass() throws {
        struct VectorContext: Decodable {
            let current_device_id: String?
            let current_device_name: String?
            let is_orches_assistant: Bool
            let locale: String
        }
        struct VectorCase: Decodable {
            let name: String
            let context: VectorContext
            let segments: [ComposerSegment]
            let expected_compiled: String
            let expected_display_text: String
        }
        struct VectorFile: Decodable {
            let compile_and_parse_cases: [VectorCase]
            let legacy_parse_cases: [VectorCase]
            let non_matching_raw_inputs: [String]
        }

        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let url = repoRoot.appendingPathComponent("contracts/aa-v3/composer-mentions-vectors.json")
        let data = try Data(contentsOf: url)
        let vectors = try JSONDecoder().decode(VectorFile.self, from: data)
        #expect(vectors.compile_and_parse_cases.count >= 5)

        for vec in vectors.legacy_parse_cases {
            let parsed = ComposerMentions.parseCompiledComposerPrompt(vec.expected_compiled)
            #expect(parsed?.segments == ComposerMentions.normalizeSegments(vec.segments))
            #expect(parsed?.displayText == vec.expected_display_text)
        }
        for vec in vectors.compile_and_parse_cases {
            let ctx = CompilePromptContext(
                currentDeviceId: vec.context.current_device_id,
                isOrchesAssistant: vec.context.is_orches_assistant,
                locale: vec.context.locale
            )
            let compiled = ComposerMentions.compileComposerPrompt(vec.segments, context: ctx)
            #expect(compiled == vec.expected_compiled, "compile mismatch on vector \(vec.name)")

            let parsed = try #require(ComposerMentions.parseCompiledComposerPrompt(
                compiled, deviceId: ctx.currentDeviceId, deviceName: vec.context.current_device_name))
            #expect(ComposerMentions.compileComposerPrompt(parsed.segments, context: ctx) == compiled)
            #expect(parsed.displayText == vec.expected_display_text)
            let draft = ComposerMentions.decodeComposerDraft(
                compiled, deviceId: ctx.currentDeviceId, deviceName: vec.context.current_device_name)
            #expect(draft == parsed.segments)
            #expect(ComposerMentions.appendPromptToSegments(
                [], compiled, deviceId: ctx.currentDeviceId, deviceName: vec.context.current_device_name) == draft)
        }

        for raw in vectors.non_matching_raw_inputs {
            #expect(ComposerMentions.parseCompiledComposerPrompt(raw) == nil)
        }
    }

    @Test("compileComposerPrompt notes E2EE exclusion and supports Orches assistant MCP guidance")
    func compileComposerPromptEncryptedAndOrches() {
        let encryptedCompiled = ComposerMentions.compileComposerPrompt(
            [.text("Check "), .mention(Self.sampleEncryptedDevice)],
            context: CompilePromptContext(currentDeviceId: "mac", locale: "en")
        )
        #expect(encryptedCompiled.contains("@[Secret Mac](#r1)"))
        #expect(encryptedCompiled.contains("E2EE and only accessible locally"))
        #expect(!encryptedCompiled.contains("orches projects secret-mac"))

        let orchesCompiled = ComposerMentions.compileComposerPrompt(
            [.text("Inspect "), .mention(Self.sampleLocalProject)],
            context: CompilePromptContext(isOrchesAssistant: true, locale: "en")
        )
        #expect(orchesCompiled.contains("Agents Anywhere tools"))
        #expect(!orchesCompiled.contains("orches CLI"))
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
            agentDisplayName: { id, fallback in fallback ?? id },
            now: Date(timeIntervalSince1970: 1_797_156_000)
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

    @Test("parseRFC3339UnixSeconds and shortAgo parse Z, fractional, and timezone offsets accurately without ISO8601DateFormatter")
    func rfc3339ParserAndShortAgo() throws {
        // Exact epoch & leap-year checks
        #expect(MentionCandidateBuilder.parseRFC3339UnixSeconds("1970-01-01T00:00:00Z") == 0)
        #expect(MentionCandidateBuilder.parseRFC3339UnixSeconds("2024-02-29T12:00:00Z") == 1_709_208_000)

        // Fractional seconds and explicit timezone offsets (+08:00 == UTC-8h)
        let utc = try #require(MentionCandidateBuilder.parseRFC3339UnixSeconds("2026-12-14T00:00:00.500Z"))
        let cst = try #require(MentionCandidateBuilder.parseRFC3339UnixSeconds("2026-12-14T08:00:00.500+08:00"))
        #expect(abs(utc - cst) < 0.001)

        let now = Date(timeIntervalSince1970: utc + 300) // +5 minutes
        #expect(MentionCandidateBuilder.shortAgo(isoString: "2026-12-14T00:00:00Z", now: now) == "5分钟前")
        #expect(MentionCandidateBuilder.shortAgo(isoString: "2026-12-14T00:04:45Z", now: now) == "刚刚")
        #expect(MentionCandidateBuilder.shortAgo(isoString: "2026-12-13T21:05:00Z", now: now) == "3小时前")
        #expect(MentionCandidateBuilder.shortAgo(isoString: "invalid", now: now) == nil)
    }

    @Test("MentionCandidateBuilder builds 500-session index fast and keeps top-K ranking parity")
    func largeSessionListPerformanceAndParity() {
        let mac = ListDevicesResponseDeviceRecord(
            id: "mac",
            name: "Mac Studio",
            platform: "macos",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-14T00:00:00Z"
        )
        let win = ListDevicesResponseDeviceRecord(
            id: "win",
            name: "Win Box",
            platform: "windows",
            connectorVersion: "3.0.0",
            modeHint: "normal",
            presence: "online",
            createdAt: "2026-12-01T00:00:00Z",
            lastSeenAt: "2026-12-14T00:00:00Z"
        )
        var sessions: [MergedSessionItem] = []
        sessions.reserveCapacity(500)
        for i in 0..<500 {
            let dev = (i % 5 == 0) ? "win" : "mac"
            let sec = String(format: "%02d", i % 60)
            let min = String(format: "%02d", (i / 60) % 60)
            sessions.append(
                MergedSessionItem(
                    id: "codex:s-\(i)",
                    title: i == 499 ? "Newest Auth Fix" : "Session Task \(i)",
                    agent: i % 2 == 0 ? "codex" : "claude",
                    deviceID: dev,
                    cwd: "/Users/me/repo-\(i % 8)",
                    state: "idle",
                    updatedAt: "2026-12-14T00:\(min):\(sec)Z"
                )
            )
        }

        let start = ContinuousClock.now
        let emptySections = MentionCandidateBuilder.buildSections(
            query: "",
            category: .all,
            context: MentionContextInfo(deviceID: "mac", cwd: "/Users/me/repo-0", sessionID: nil),
            devices: [mac, win],
            deviceColors: [:],
            encryptedDeviceIDs: [],
            sessions: sessions,
            projectsByDevice: [:],
            agentsByDevice: ["mac": [MentionAgentDescriptor(id: "codex", name: "Codex")]],
            fileEntries: [],
            activeFileDevice: mac,
            effectiveFileCwd: "/Users/me/repo-0",
            agentDisplayName: { id, fallback in fallback ?? id },
            now: Date(timeIntervalSince1970: 1_797_206_400)
        )
        let filteredSections = MentionCandidateBuilder.buildSections(
            query: "Auth Fix",
            category: .all,
            context: MentionContextInfo(deviceID: "mac", cwd: "/Users/me/repo-0", sessionID: nil),
            devices: [mac, win],
            deviceColors: [:],
            encryptedDeviceIDs: [],
            sessions: sessions,
            projectsByDevice: [:],
            agentsByDevice: ["mac": [MentionAgentDescriptor(id: "codex", name: "Codex")]],
            fileEntries: [],
            activeFileDevice: mac,
            effectiveFileCwd: "/Users/me/repo-0",
            agentDisplayName: { id, fallback in fallback ?? id },
            now: Date(timeIntervalSince1970: 1_797_206_400)
        )
        let elapsed = ContinuousClock.now - start

        #expect(emptySections.first(where: { $0.kind == .session })?.items.count == 4)
        #expect(emptySections.first(where: { $0.kind == .session })?.items.first?.mention.sessionId == "codex:s-499")
        #expect(filteredSections.first(where: { $0.kind == .session })?.items.first?.mention.sessionId == "codex:s-499")
        // Previously took >400ms (x10 = 4s) due to per-session ISO8601DateFormatter; must now stay well under 100ms even in Debug.
        #expect(elapsed < .milliseconds(150), "buildSections took \(elapsed)")
    }

    @Test("Missing origin is never treated as a resource local to another device")
    func missingOrigin() {
        let prompt = ComposerMentions.compileComposerPrompt(
            [.mention(Self.sampleFileLocal)], context: CompilePromptContext(currentDeviceId: "mac"))
        let segments = ComposerMentions.decodeComposerDraft(prompt)
        for assistant in [false, true] {
            let wire = ComposerMentions.compileComposerPrompt(
                segments, context: CompilePromptContext(currentDeviceId: "win", isOrchesAssistant: assistant))
            #expect(!wire.contains("引用的本机资源"))
            #expect(wire.contains(" device="))
        }
    }

    @Test("titleFromMessage and appendPromptToSegments resolve compiled <aa-refs> cleanly")
    func titleAndPromptAppendForCompiledMentions() {
        let compiled = ComposerMentions.compileComposerPrompt(
            [.text("请看 "), .mention(Self.sampleSession), .text(" 修改 "), .mention(Self.sampleFileLocal)],
            context: CompilePromptContext(currentDeviceId: "mac", locale: "zh-CN")
        )
        #expect(SessionTitles.titleFromMessage(compiled) == "请看 @修复自动更新 修改 @composer.tsx")

        let appended = ComposerMentions.appendPromptToSegments(
            [.text("补充：")], compiled, deviceId: "mac", deviceName: "MacBook Pro")
        #expect(appended[3] == .mention(Self.sampleFileLocal))
        let draft = ComposerMentions.decodeComposerDraft(compiled, deviceId: "mac", deviceName: "MacBook Pro")
        #expect(draft[3] == .mention(Self.sampleFileLocal))
        #expect(appended.count == 4)
        #expect(appended[0] == .text("补充：\n请看 "))
        guard case .mention(let restored) = appended[1] else { Issue.record("Missing session"); return }
        #expect(restored.key == Self.sampleSession.key)
        #expect(restored.label == Self.sampleSession.label)
    }
}
