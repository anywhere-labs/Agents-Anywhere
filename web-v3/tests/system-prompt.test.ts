import { describe, expect, it } from "vitest"

import { buildOrchesSystemPrompt } from "@/lib/assistant/system-prompt"

describe("buildOrchesSystemPrompt", () => {
  it("includes full AA MCP discovery, wait_session, lock, and approval guidance when AA MCP is connected", () => {
    const prompt = buildOrchesSystemPrompt({
      mcpServers: [
        { id: "aa-local", name: "MacBook Pro", url: "http://127.0.0.1:18940/mcp", enabled: true, isBuiltInAA: true },
        { id: "gh", name: "GitHub", url: "https://mcp.github.example/mcp", enabled: true },
      ],
      hasVfs: true,
      hasJsRun: true,
      approvalMode: "ask",
      localDeviceName: "MacBook Pro",
    })
    expect(prompt).toContain("list_devices")
    expect(prompt).toContain("list_agents")
    expect(prompt).toContain("list_projects")
    expect(prompt).toContain("wait_session")
    expect(prompt).toContain("locked_by_other_writer")
    expect(prompt).toContain("answer_approval")
    expect(prompt).toContain("read_file")
    expect(prompt).toContain("write_file")
    expect(prompt).toContain("save_to_drive")
    expect(prompt).toContain("run_shell")
    expect(prompt).toContain("open_terminal")
    expect(prompt).toContain("GitHub")
    expect(prompt).toContain("vfs_edit")
    expect(prompt).toContain("js_run")
  })

  it("explains how to enable AA MCP when no built-in AA server is mounted and adapts to read_only mode", () => {
    const prompt = buildOrchesSystemPrompt({
      mcpServers: [],
      hasVfs: false,
      hasJsRun: false,
      approvalMode: "read_only",
    })
    expect(prompt).toContain("No Agents Anywhere MCP server is mounted")
    expect(prompt).toContain("read-only")
    expect(prompt).toContain("run_shell")
    expect(prompt).toContain("write_file")
    expect(prompt).not.toContain("js_run` executes")
  })
})
