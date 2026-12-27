import { useCallback } from "react"
import { toast } from "sonner"
import type { ComposerCommand, Delivery } from "./composer"
import { useI18n } from "@/components/i18n-provider"
import type { CommandInvocation } from "@/lib/aap/web-client"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { CommandDescriptorView } from "@/lib/types/v3"
import type { TunnelDevice } from "@/lib/workbench/device-info"

export function useSessionCommands({
  call,
  canCompact,
  canFork,
  canInterrupt,
  canRename,
  compact,
  forkAt,
  handleStop,
  handleSubmit,
  lastAssistantId,
  rename,
  running,
  sessionId,
  tunnelDevice,
  tunnelManager,
}: {
  call: <T>(task: () => Promise<T>) => Promise<T | undefined>
  canCompact: boolean
  canFork: boolean
  canInterrupt: boolean
  canRename: boolean
  running: boolean
  compact: (instructions?: string) => void
  forkAt: (messageId: string) => void
  handleStop: () => void
  handleSubmit: (text: string, delivery: Delivery, command?: CommandInvocation) => Promise<boolean>
  lastAssistantId?: string | null
  rename: (name: string) => Promise<unknown>
  sessionId: string
  tunnelDevice: TunnelDevice | null
  tunnelManager: DeviceTunnelManager | null
}) {
  const { t } = useI18n()
  return useCallback(
    (rawCommands: readonly CommandDescriptorView[]): ComposerCommand[] => {
      const list: ComposerCommand[] = []
      const seen = new Set<string>()
      for (const cmd of rawCommands) {
        if (cmd.disabled) continue
        const cmdName = cmd.name.replace(/^\//, "")
        if (!cmdName || seen.has(cmdName.toLowerCase())) continue
        seen.add(cmdName.toLowerCase())
        list.push({
          name: cmdName,
          description: cmd.description ?? "",
          ...(cmd.execution !== "action" ? { allowAttachments: true } : {}),
          run: async (arg, delivery) => {
            if (!tunnelManager || !tunnelDevice) return false
            if (cmd.execution === "action") {
              const res = await call(() =>
                tunnelManager.runSessionCommand(tunnelDevice, sessionId, cmd.id, arg || undefined)
              )
              if (res) {
                toast.success(res.notice || t("composer.commandDone"))
                return true
              }
              return false
            }
            return handleSubmit("", delivery, { id: cmd.id, name: cmdName, ...(arg ? { args: arg } : {}) })
          },
        })
      }
      if (canCompact && !seen.has("compact")) {
        list.push({
          name: "compact",
          description: t("composer.cmdCompact"),
          run: (arg) => compact(arg || undefined),
        })
      }
      if (canRename && !seen.has("rename")) {
        list.push({
          name: "rename",
          description: t("composer.cmdRename"),
          run: async (arg) => {
            if (arg) await rename(arg)
          },
        })
      }
      if (canFork && lastAssistantId && !seen.has("fork")) {
        list.push({ name: "fork", description: t("composer.cmdFork"), run: () => forkAt(lastAssistantId) })
      }
      if (running && canInterrupt && !seen.has("stop")) {
        list.push({ name: "stop", description: t("composer.cmdStop"), run: handleStop })
      }
      return list
    },
    [
      call,
      canCompact,
      canFork,
      canInterrupt,
      canRename,
      compact,
      forkAt,
      handleStop,
      handleSubmit,
      lastAssistantId,
      rename,
      running,
      sessionId,
      t,
      tunnelDevice,
      tunnelManager,
    ]
  )
}
