// Single source of truth for Desktop local MCP availability and ready-to-paste external client
// (Claude Desktop / Cursor / Codex) config snippets.

import type { LocalAdminLocalMcpConfig, LocalAdminStatus } from "@/lib/platform/desktop"

export const LOCAL_MCP_SERVER_ID = "aa-local-mcp"

/** Whether the local Connector currently permits loopback Local MCP (offline, normal, or encrypted when opted in). */
export function isLocalMcpAvailable(status: LocalAdminStatus | null | undefined): boolean {
  if (!status) return false
  return typeof status.allow_local_mcp === "boolean"
    ? status.allow_local_mcp
    : Boolean(status.allow_mcp)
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
    2,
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
    2,
  )

  return { stdioJson, httpJson }
}
