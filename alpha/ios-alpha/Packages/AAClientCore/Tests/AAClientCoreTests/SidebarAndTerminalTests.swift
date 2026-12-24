import Foundation
import MeshCall
import Testing
@testable import AAClientCore

@Suite("TerminalWireFrameMapper & SidebarTree")
struct SidebarAndTerminalTests {
    @Test("TerminalWireFrameMapper encodes raw UTF-8 snapshot/output to base64 and maps control/exit")
    func terminalInboundMapping() throws {
        let snap = JSONValue.object([
            "type": .string("snapshot"),
            "seq": .int(7),
            "data": .string("\u{001B}[32m$ \u{001B}[0m"),
            "cols": .int(100),
            "rows": .int(30),
        ])
        let mappedSnap = try #require(TerminalWireFrameMapper.inboundBridgeFrame(from: snap, terminalID: "term_1"))
        #expect(mappedSnap.type == "term.snapshot")
        #expect(mappedSnap.payload["terminal_id"]?.stringValue == "term_1")
        #expect(mappedSnap.payload["seq"]?.intValue == 7)
        let b64 = try #require(mappedSnap.payload["data"]?.stringValue)
        let decoded = Data(base64Encoded: b64).flatMap { String(data: $0, encoding: .utf8) }
        #expect(decoded == "\u{001B}[32m$ \u{001B}[0m")

        let control = JSONValue.object([
            "type": .string("control"),
            "generation": .int(3),
            "controller_id": .string("principal:usr_1"),
            "controller_label": .string("iPhone"),
            "controller_connected": .bool(true),
            "you": .bool(true),
            "cols": .int(100),
            "rows": .int(30),
        ])
        let mappedCtrl = try #require(TerminalWireFrameMapper.inboundBridgeFrame(from: control, terminalID: "term_1"))
        #expect(mappedCtrl.type == "term.control")
        #expect(mappedCtrl.payload["controller"]?["client_id"]?.stringValue == "principal:usr_1")
        #expect(mappedCtrl.payload["controller"]?["label"]?.stringValue == "iPhone")
        #expect(mappedCtrl.payload["you"]?.boolValue == true)

        let exitFrame = JSONValue.object([
            "type": .string("exit"),
            "exit_code": .int(0),
            "signal": .string("SIGTERM"),
        ])
        let mappedExit = try #require(TerminalWireFrameMapper.inboundBridgeFrame(from: exitFrame, terminalID: "term_1"))
        #expect(mappedExit.type == "term.exit")
        #expect(mappedExit.payload["exit_signal"]?.stringValue == "SIGTERM")
    }

    @Test("TerminalWireFrameMapper decodes base64 term.input to UTF-8 for Connector")
    func terminalOutboundInputMapping() throws {
        let rawInput = JSONValue.object([
            "v": .int(3),
            "type": .string("term.input"),
            "terminal_id": .string("term_1"),
            "data": .string(Data("ls -la\r".utf8).base64EncodedString()),
            "generation": .double(2.0),
        ])
        let mapped = try #require(TerminalWireFrameMapper.outboundConnectorFrame(type: "term.input", raw: rawInput))
        #expect(mapped["type"]?.stringValue == "input")
        #expect(mapped["data"]?.stringValue == "ls -la\r")
        #expect(mapped["generation"]?.intValue == 2)
    }

    @Test("SidebarTree matches web-v3 project naming, home directory label, worktree folding, and sort order")
    func sidebarTreeParity() {
        #expect(SidebarTree.formatProjectDisplayName(cwd: "/Users/alice", customName: "~") == "主目录")
        #expect(SidebarTree.formatProjectDisplayName(cwd: "/Users/alice", customName: nil) == "主目录")
        #expect(SidebarTree.formatProjectDisplayName(cwd: "/Users/alice/code/app", customName: nil) == "app")
        #expect(SidebarTree.projectCwdOf("/Users/alice/code/app/.claude/worktrees/feat-1") == "/Users/alice/code/app")
        #expect(SidebarTree.resolveProjectCwd("/tmp/scratch-1") == nil)
        #expect(SidebarTree.resolveProjectCwd("/Users/alice/.agents-anywhere/workspaces/s1") == nil)

        let sessions = [
            MergedSessionItem(
                id: "s_old", title: "Old", agent: "codex", deviceID: "d1",
                cwd: "/Users/alice/code/alpha", state: "idle", updatedAt: "2026-12-01T10:00:00Z"
            ),
            MergedSessionItem(
                id: "s_new", title: "New", agent: "claude", deviceID: "d1",
                cwd: "/Users/alice/code/zeta", state: "idle", updatedAt: "2026-12-11T10:00:00Z"
            ),
            MergedSessionItem(
                id: "s_wt", title: "Worktree", agent: "claude", deviceID: "d1",
                cwd: "/Users/alice/code/zeta/.claude/worktrees/wt-1", state: "running", updatedAt: "2026-12-11T11:00:00Z"
            ),
            MergedSessionItem(
                id: "s_tmp", title: "Scratch", agent: "claude", deviceID: "d1",
                cwd: "/Users/alice/.claude/tmp", state: "idle", updatedAt: "2026-12-11T12:00:00Z"
            ),
        ]

        // Recent mode: `zeta` (has running worktree + newer) MUST sort before `alpha` (NOT alphabetically!).
        let recent = SidebarTree.buildProjects(
            deviceIDs: ["d1"],
            sessions: sessions,
            projectsByDevice: [:],
            sortModeByDevice: ["d1": .recent]
        )
        #expect(recent.regular.map(\.name) == ["zeta", "alpha"])
        #expect(recent.regular.first?.hasRunning == true)
        #expect(recent.regular.first?.sessions.count == 2)
        #expect(recent.recentTemporary.map(\.id) == ["s_tmp"])

        // Manual mode: `sortKey` strictly determines order (`alpha` before `zeta`).
        let records = [
            SidebarProjectInput(id: "p1", cwd: "/Users/alice/code/alpha", name: "Alpha Custom", pinned: false, manual: true, sortKey: "a0"),
            SidebarProjectInput(id: "p2", cwd: "/Users/alice/code/zeta", name: "zeta", pinned: false, manual: true, sortKey: "b0"),
        ]
        let manual = SidebarTree.buildProjects(
            deviceIDs: ["d1"],
            sessions: sessions,
            projectsByDevice: ["d1": records],
            sortModeByDevice: ["d1": .manual]
        )
        #expect(manual.regular.map(\.name) == ["Alpha Custom", "zeta"])

        // Ranked items with valid sortKey precede legacy/unranked empty-sortKey items in manual mode,
        // newly created items with top sortKey sit #1, pinned projects honor sortKey in recent mode,
        // and running projects tie-break by updatedAt DESC.
        let rankedManual = SidebarTree.buildProjects(
            deviceIDs: ["d1"],
            sessions: [
                MergedSessionItem(id: "s-old", title: "Old", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/alpha", state: "idle", pinned: false, sortKey: "a0", updatedAt: "2026-12-12T08:00:00Z"),
                MergedSessionItem(id: "s-new-top", title: "New", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/alpha", state: "idle", pinned: false, sortKey: "F", updatedAt: "2026-12-12T12:00:00Z"),
                MergedSessionItem(id: "s-legacy", title: "Legacy", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/alpha", state: "idle", pinned: false, sortKey: "", updatedAt: "2026-01-01T00:00:00Z"),
                MergedSessionItem(id: "s-legacy-proj", title: "Legacy Proj", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/legacy-unrecorded", state: "idle", pinned: false, sortKey: "", updatedAt: "2026-01-01T00:00:00Z"),
            ],
            projectsByDevice: ["d1": records],
            sortModeByDevice: ["d1": .manual]
        )
        #expect(rankedManual.regular.first?.name == "Alpha Custom")
        #expect(rankedManual.regular.last?.name == "legacy-unrecorded")
        #expect(rankedManual.regular.first(where: { $0.name == "Alpha Custom" })?.sessions.map(\.id) == ["s-new-top", "s-old", "s-legacy"])

        let pinnedAndRunning = SidebarTree.buildProjects(
            deviceIDs: ["d1"],
            sessions: [
                MergedSessionItem(id: "s-run-old", title: "Run Old", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/aaa-run", state: "running", pinned: false, updatedAt: "2026-12-12T08:00:00Z"),
                MergedSessionItem(id: "s-run-new", title: "Run New", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/zzz-run", state: "running", pinned: false, updatedAt: "2026-12-12T12:00:00Z"),
            ],
            projectsByDevice: [
                "d1": [
                    SidebarProjectInput(id: "pin2", cwd: "/Users/alice/code/pin2", name: "Pin 2", pinned: true, manual: true, sortKey: "b0", updatedAt: "2026-12-12T12:00:00Z"),
                    SidebarProjectInput(id: "pin1", cwd: "/Users/alice/code/pin1", name: "Pin 1", pinned: true, manual: true, sortKey: "a0", updatedAt: "2026-12-12T07:00:00Z"),
                ]
            ],
            sortModeByDevice: ["d1": .recent]
        )
        #expect(pinnedAndRunning.pinned.map(\.projectID) == ["pin1", "pin2"])
        #expect(pinnedAndRunning.regular.map(\.name) == ["zzz-run", "aaa-run"])
    }

    @Test("SidebarTree groups native project roots without changing execution cwd")
    func nativeProjectGroupingPreservesCwd() {
        let root = "/home/zhi/.zcode/workspace/b2913dd4-8d63-4407-b61d-49fa5db63e58"
        let sessions = [
            MergedSessionItem(
                id: "z1", title: "One", agent: "zcode", deviceID: "d1",
                cwd: "/home/zhi/.zcode/workspace/draft-one", state: "idle",
                projectRoot: root, projectName: "工具汇总", updatedAt: "2026-12-20T10:00:00Z"
            ),
            MergedSessionItem(
                id: "z2", title: "Two", agent: "zcode", deviceID: "d1",
                cwd: "/home/zhi/.zcode/workspace/draft-two", state: "idle",
                projectRoot: root, projectName: "工具汇总", updatedAt: "2026-12-20T11:00:00Z"
            ),
        ]
        let built = SidebarTree.buildProjects(
            deviceIDs: ["d1"],
            sessions: sessions,
            projectsByDevice: ["d1": [
                SidebarProjectInput(id: "p-tools", cwd: root, name: "工具汇总", pinned: false, manual: true, updatedAt: "2026-12-20T11:00:00Z")
            ]],
            sortModeByDevice: ["d1": .recent]
        )
        #expect(built.regular.count == 1)
        #expect(built.regular.first?.cwd == root)
        #expect(built.regular.first?.name == "工具汇总")
        #expect(built.regular.first?.sessions.map(\.id) == ["z2", "z1"])
        #expect(built.regular.first?.sessions.map(\.cwd) == [
            "/home/zhi/.zcode/workspace/draft-two",
            "/home/zhi/.zcode/workspace/draft-one",
        ])
    }

    @Test("SidebarTree unified hide filters hidden/archived sessions & projects, preserves pinned, and collects recovery items")
    func unifiedHideAndRecoveryParity() throws {
        // Backward-compatible cache decode when archived/hidden keys are absent
        let legacyJSON = #"{"id":"s0","title":"Legacy","agent":"codex","device_id":"d1","cwd":"/Users/alice/app","state":"idle","unread":false,"pinned":false,"updated_at":"2026-12-10T00:00:00Z"}"#
        let decoded = try JSONDecoder().decode(MergedSessionItem.self, from: Data(legacyJSON.utf8))
        #expect(decoded.archived == false)
        #expect(decoded.hidden == false)
        #expect(decoded.isHiddenByMeta == false)

        let records = [
            SidebarProjectInput(id: "p_hidden", cwd: "/Users/alice/code/secret", name: "Secret", pinned: false, manual: true, sortKey: "", archived: true, updatedAt: "2026-12-12T08:00:00Z"),
            SidebarProjectInput(id: "p_vis", cwd: "/Users/alice/code/open", name: "Open", pinned: false, manual: true, sortKey: "", archived: false, updatedAt: "2026-12-12T07:00:00Z"),
        ]
        let sessions = [
            // Non-pinned session under hidden project -> hidden along with project (counts toward hiddenSessionCount)
            MergedSessionItem(id: "s_in_hidden", title: "Under Hidden", agent: "claude", deviceID: "d1", cwd: "/Users/alice/code/secret", state: "running", pinned: false, archived: false, hidden: false, updatedAt: "2026-12-12T09:00:00Z"),
            // Pinned session under hidden project -> intentionally STAYS visible!
            MergedSessionItem(id: "s_pinned_in_hidden", title: "Pinned Under Hidden", agent: "claude", deviceID: "d1", cwd: "/Users/alice/code/secret", state: "idle", pinned: true, archived: false, hidden: false, updatedAt: "2026-12-12T09:10:00Z"),
            // Individually hidden session under hidden project -> listed in hiddenSessions with parentProjectName
            MergedSessionItem(id: "s_arch_in_hidden", title: "Archived Under Hidden", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/secret", state: "idle", pinned: false, archived: true, hidden: false, updatedAt: "2026-12-12T09:20:00Z"),
            // Internally suppressed session -> NEVER visible, NEVER in recovery list
            MergedSessionItem(id: "s_internal_hidden", title: "Internal", agent: "codex", deviceID: "d1", cwd: "/Users/alice/code/open", state: "idle", pinned: false, archived: false, hidden: true, updatedAt: "2026-12-12T09:30:00Z"),
            // Individually hidden session under visible project -> listed in hiddenSessions with nil parentProjectName
            MergedSessionItem(id: "s_arch_open", title: "Archived Open", agent: "antigravity", deviceID: "d1", cwd: "/Users/alice/code/open", state: "idle", pinned: false, archived: true, hidden: false, updatedAt: "2026-12-12T09:40:00Z"),
            // Regular visible session
            MergedSessionItem(id: "s_vis", title: "Visible", agent: "antigravity", deviceID: "d1", cwd: "/Users/alice/code/open", state: "idle", pinned: false, archived: false, hidden: false, updatedAt: "2026-12-12T09:50:00Z"),
        ]

        let visible = SidebarTree.filterVisibleSessions(sessions, projectsByDevice: ["d1": records])
        #expect(Set(visible.map(\.id)) == Set(["s_pinned_in_hidden", "s_vis"]))

        let built = SidebarTree.buildProjects(
            deviceIDs: ["d1"],
            sessions: sessions,
            projectsByDevice: ["d1": records],
            sortModeByDevice: ["d1": .recent]
        )
        #expect(built.regular.map(\.name) == ["Open"])
        #expect(built.regular.first?.sessions.map(\.id) == ["s_vis"])

        let recovery = SidebarTree.collectHiddenItemsForDevice(
            deviceID: "d1",
            sessions: sessions,
            records: records
        )
        #expect(recovery.hiddenProjects.count == 1)
        #expect(recovery.hiddenProjects.first?.record.id == "p_hidden")
        #expect(recovery.hiddenProjects.first?.hiddenSessionCount == 1)
        #expect(recovery.hiddenProjects.first?.canonicalCwd == "/Users/alice/code/secret")

        #expect(recovery.hiddenSessions.map(\.session.id) == ["s_arch_open", "s_arch_in_hidden"])
        #expect(recovery.hiddenSessions[0].parentProjectID == nil)
        #expect(recovery.hiddenSessions[1].parentProjectID == "p_hidden")
        #expect(recovery.hiddenSessions[1].parentProjectName == "Secret")

        let parent = SidebarTree.findHiddenParentProject(deviceID: "d1", session: sessions[2], records: records)
        #expect(parent?.id == "p_hidden")
        #expect(SidebarTree.tildePath("/Users/alice/code/secret") == "~/code/secret")
    }

    @Test("resolveDevicePath joins relative paths against Windows, UNC, and POSIX session cwd")
    func resolveDevicePathCrossPlatform() {
        // Windows cwd with backslash separator + forward-slash relative path
        #expect(
            SidebarTree.resolveDevicePath("docs/回归测试文档.md", cwd: #"D:\mc-server\lobby"#)
                == #"D:\mc-server\lobby\docs\回归测试文档.md"#
        )
        #expect(
            SidebarTree.resolveDevicePath("./docs/回归测试文档.md", cwd: #"D:\mc-server\lobby\"#)
                == #"D:\mc-server\lobby\docs\回归测试文档.md"#
        )
        // POSIX cwd
        #expect(
            SidebarTree.resolveDevicePath("./src/app.swift", cwd: "/Users/alice/code/repo")
                == "/Users/alice/code/repo/src/app.swift"
        )
        #expect(
            SidebarTree.resolveDevicePath("README.md", cwd: "/Users/alice/code/repo/")
                == "/Users/alice/code/repo/README.md"
        )
        // UNC share cwd
        #expect(
            SidebarTree.resolveDevicePath("docs/plan.md", cwd: #"\\fileserver\projects\mc"#)
                == #"\\fileserver\projects\mc\docs\plan.md"#
        )
        // URI-prefixed Windows drive path repaired cleanly without duplicating cwd
        #expect(
            SidebarTree.resolveDevicePath("/D:/mc-server/docs/回归测试文档.md", cwd: #"C:\Users\Huany"#)
                == "D:/mc-server/docs/回归测试文档.md"
        )
        // Already-absolute POSIX / Windows / home paths stay untouched
        #expect(SidebarTree.resolveDevicePath("/etc/hosts", cwd: "/Users/alice") == "/etc/hosts")
        #expect(SidebarTree.resolveDevicePath("~/notes.md", cwd: "/Users/alice/repo") == "~/notes.md")
        #expect(SidebarTree.resolveDevicePath(#"C:\Temp\a.txt"#, cwd: #"D:\work"#) == #"C:\Temp\a.txt"#)
        // Empty / nil cwd returns trimmed relative path untouched
        #expect(SidebarTree.resolveDevicePath("docs/a.md", cwd: nil) == "docs/a.md")
        #expect(SidebarTree.resolveDevicePath("docs/a.md", cwd: "") == "docs/a.md")
    }
}
