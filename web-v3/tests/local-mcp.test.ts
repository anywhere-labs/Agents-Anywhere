import { describe, expect, it } from "vitest"

import {
  buildExternalMcpJsonSnippets,
  isLocalMcpAvailable,
  isOrchesLocalMcpEnabled,
} from "@/lib/assistant/local-mcp"
import { requiresToolConfirmation } from "@/lib/assistant/mcp-client"
import type { LocalAdminLocalMcpConfig, LocalAdminStatus } from "@/lib/platform/desktop"

function makeStatus(overrides: Partial<LocalAdminStatus> = {}): LocalAdminStatus {
  return {
    pid: 1234,
    instance_nonce: "nonce",
    host_mode: "rpc",
    connector_version: "3.0.0-alpha.1",
    data_dir: "/tmp/aa",
    started_at: "2026-12-06T00:00:00Z",
    router_url: "ws://127.0.0.1:1",
    http_url: "http://127.0.0.1:1",
    logged_in: false,
    online: false,
    mode: null,
    needs_enrollment_choice: false,
    active_profile_id: null,
    server_url: null,
    user: null,
    device_id: null,
    device_name: "This Computer",
    device_color: null,
    allow_mcp: true,
    allow_local_mcp: true,
    allow_cloud_mcp: false,
    mcp_url: "http://127.0.0.1:18940/mcp",
    e2e_public_key: null,
    connection: "offline",
    last_error: null,
    remote_logout_seq: 0,
    ...overrides,
  }
}

describe("local MCP availability & Orches auto-enablement", () => {
  it("allows loopback local MCP in offline, normal, and opt-in encrypted modes (when allow_local_mcp is enabled)", () => {
    const offlineOn = makeStatus({ mode: null, allow_mcp: true, allow_local_mcp: true, allow_cloud_mcp: false })
    const offlineOff = makeStatus({ mode: null, allow_mcp: false, allow_local_mcp: false, allow_cloud_mcp: false, mcp_url: null })
    const normalOn = makeStatus({ mode: "normal", allow_mcp: true, allow_local_mcp: true, allow_cloud_mcp: true, logged_in: true, online: true })
    const normalLocalOffCloudOn = makeStatus({
      mode: "normal",
      allow_mcp: true,
      allow_local_mcp: false,
      allow_cloud_mcp: true,
      mcp_url: null,
      logged_in: true,
      online: true,
    })
    const encryptedOn = makeStatus({ mode: "encrypted", allow_mcp: true, allow_local_mcp: true, allow_cloud_mcp: false, logged_in: true, online: true })
    const encryptedOff = makeStatus({
      mode: "encrypted",
      allow_mcp: false,
      allow_local_mcp: false,
      allow_cloud_mcp: false,
      mcp_url: null,
      logged_in: true,
      online: true,
    })

    expect(isLocalMcpAvailable(offlineOn)).toBe(true)
    expect(isLocalMcpAvailable(offlineOff)).toBe(false)
    expect(isLocalMcpAvailable(normalOn)).toBe(true)
    expect(isLocalMcpAvailable(normalLocalOffCloudOn)).toBe(false)
    expect(isLocalMcpAvailable(encryptedOn)).toBe(true)
    expect(isLocalMcpAvailable(encryptedOff)).toBe(false)

    // Default ON offline when preference is unset
    expect(isOrchesLocalMcpEnabled({ assistantMcpServers: [] }, offlineOn)).toBe(true)
    // Respects explicit opt-out offline
    expect(
      isOrchesLocalMcpEnabled({ assistantLocalMcpEnabled: false, assistantMcpServers: [] }, offlineOn)
    ).toBe(false)
    // Signed-in sessions ALWAYS use the remote Cloud MCP endpoint (never offline Local MCP),
    // even if assistantLocalMcpEnabled was previously turned on offline.
    expect(isOrchesLocalMcpEnabled({ assistantMcpServers: [] }, normalOn)).toBe(false)
    expect(
      isOrchesLocalMcpEnabled(
        {
          assistantLocalMcpEnabled: true,
          assistantMcpServers: [],
        },
        normalOn
      )
    ).toBe(false)
    expect(
      isOrchesLocalMcpEnabled(
        {
          assistantLocalMcpEnabled: true,
          assistantMcpServers: [
            { id: "aa-1", name: "AA /mcp", url: "https://aa.test/mcp", enabled: true, isBuiltInAA: true },
          ],
        },
        normalOn
      )
    ).toBe(false)
    expect(isOrchesLocalMcpEnabled({ assistantLocalMcpEnabled: true, assistantMcpServers: [] }, offlineOn, true)).toBe(
      false
    )
    // Signed-in encrypted devices still do not auto-attach offline Local MCP into Cloud Orches
    expect(
      isOrchesLocalMcpEnabled({ assistantLocalMcpEnabled: true, assistantMcpServers: [] }, encryptedOn)
    ).toBe(false)
  })

  it("formats ready-to-paste stdio and Streamable HTTP client JSON snippets", () => {
    const cfg: LocalAdminLocalMcpConfig = {
      allow_mcp: true,
      mode: null,
      url: "http://127.0.0.1:18940/mcp",
      token: "aamcp_local_secret",
      data_dir: "/Users/test/.agents-anywhere/connector-v3",
      stdio_command: "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
      stdio_args: ["/app/desktop-entry.mjs", "mcp", "serve"],
      stdio_env: { ELECTRON_RUN_AS_NODE: "1" },
    }
    const { stdioJson, httpJson } = buildExternalMcpJsonSnippets(cfg)
    const stdio = JSON.parse(stdioJson) as {
      mcpServers: { "agents-anywhere": { command: string; args: string[]; env?: Record<string, string> } }
    }
    const http = JSON.parse(httpJson) as {
      mcpServers: { "agents-anywhere": { url: string; headers: { Authorization: string } } }
    }
    expect(stdio.mcpServers["agents-anywhere"].command).toBe(cfg.stdio_command)
    expect(stdio.mcpServers["agents-anywhere"].args).toEqual(cfg.stdio_args)
    expect(stdio.mcpServers["agents-anywhere"].env).toEqual({ ELECTRON_RUN_AS_NODE: "1" })
    expect(http.mcpServers["agents-anywhere"].url).toBe("http://127.0.0.1:18940/mcp")
    expect(http.mcpServers["agents-anywhere"].headers.Authorization).toBe("Bearer aamcp_local_secret")

    // Omits env block when empty
    const noEnv = JSON.parse(buildExternalMcpJsonSnippets({ ...cfg, stdio_env: {} }).stdioJson) as {
      mcpServers: { "agents-anywhere": { env?: Record<string, string> } }
    }
    expect("env" in noEnv.mcpServers["agents-anywhere"]).toBe(false)
  })

  it("treats list_agents as read-only for AA MCP while keeping write tools gated", () => {
    expect(requiresToolConfirmation({ name: "list_agents", source: "aa" })).toBe(false)
    expect(requiresToolConfirmation({ name: "list_devices", source: "aa" })).toBe(false)
    expect(requiresToolConfirmation({ name: "create_session", source: "aa" })).toBe(true)
    expect(requiresToolConfirmation({ name: "send_message", source: "aa" })).toBe(true)
  })
})
