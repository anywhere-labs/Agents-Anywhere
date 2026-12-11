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
    }
}
