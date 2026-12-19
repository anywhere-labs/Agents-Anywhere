// Single source of truth for Desktop local MCP availability, Orches enablement,
// and ready-to-paste external client (Claude Desktop / Cursor / Codex) config snippets.

import type {
  DesktopBridge,
  LocalAdminLocalMcpConfig,
  LocalAdminStatus,
} from "@/lib/platform/desktop"
import type { AssistantMcpServerConfig, UserPreferences } from "@/lib/storage/idb"

export const LOCAL_MCP_SERVER_ID = "aa-local-mcp"

/** Whether the local Connector currently permits loopback Local MCP (offline, normal, or encrypted when opted in). */
export function isLocalMcpAvailable(status: LocalAdminStatus | null | undefined): boolean {
  if (!status) return false
  return typeof status.allow_local_mcp === "boolean" ? status.allow_local_mcp : Boolean(status.allow_mcp)
}

/**
 * Whether Orches should attach this machine's offline local MCP endpoint on the next run.
 * Signed-in sessions ALWAYS use the remote Cloud MCP endpoint instead of local MCP.
 */
export function isOrchesLocalMcpEnabled(
  preferences: Pick<UserPreferences, "assistantLocalMcpEnabled" | "assistantMcpServers">,
  status: LocalAdminStatus | null | undefined,
  isLoggedIn?: boolean
): boolean {
  if (isLoggedIn || status?.logged_in) return false
  if (!isLocalMcpAvailable(status)) return false
  if (typeof preferences.assistantLocalMcpEnabled === "boolean") {
    return preferences.assistantLocalMcpEnabled
  }
  // Default ON offline when no remote built-in AA /mcp is mounted.
  return !preferences.assistantMcpServers.some((srv) => srv.enabled && srv.isBuiltInAA)
}

/** Fetch the current local MCP URL & Bearer token as an `AssistantMcpServerConfig` for Pi Lite. */
export async function resolveOrchesLocalMcpServer(
  bridge: DesktopBridge | null | undefined,
  deviceName: string
): Promise<AssistantMcpServerConfig | null> {
  if (!bridge?.auth.getLocalMcp) return null
  const cfg = await bridge.auth.getLocalMcp().catch(() => null)
  if (!cfg || !cfg.allow_mcp || !cfg.url || !cfg.token) {
    return null
  }
  return {
    id: LOCAL_MCP_SERVER_ID,
    name: deviceName,
    url: cfg.url,
    token: cfg.token,
    enabled: true,
    isBuiltInAA: true,
  }
}

export interface ExternalMcpSnippets {
  stdioJson: string
  httpJson: string
}

/** Build ready-to-paste `mcpServers` JSON snippets for Claude Desktop / Cursor / Codex. */
export function buildExternalMcpJsonSnippets(config: LocalAdminLocalMcpConfig): ExternalMcpSnippets {
  const stdioEnv = config.stdio_env ?? {}
  const hasEnv = Object.keys(stdioEnv).length > 0
  const stdioEntry: Record<string, unknown> = {
    command: config.stdio_command ?? "anywhere-cli",
    args: config.stdio_args ?? ["mcp", "serve"],
    ...(hasEnv ? { env: stdioEnv } : {}),
  }
  const stdioJson = JSON.stringify(
    {
      mcpServers: {
        "agents-anywhere": stdioEntry,
      },
    },
    null,
    2
  )

  const httpEntry: Record<string, unknown> = {
    url: config.url ?? "",
    ...(config.token ? { headers: { Authorization: `Bearer ${config.token}` } } : {}),
  }
  const httpJson = JSON.stringify(
    {
      mcpServers: {
        "agents-anywhere": httpEntry,
      },
    },
    null,
    2
  )

  return { stdioJson, httpJson }
}
