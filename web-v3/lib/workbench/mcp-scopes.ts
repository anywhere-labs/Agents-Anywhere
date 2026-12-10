import type { MessageKey } from "@/lib/i18n"

export const MCP_SCOPE_LABELS: Partial<Record<string, MessageKey>> = {
  "devices:read": "settings.scope.devicesRead",
  "sessions:read": "settings.scope.sessionsRead",
  "sessions:write": "settings.scope.sessionsWrite",
  "approvals:answer": "settings.scope.approvalsAnswer",
}
