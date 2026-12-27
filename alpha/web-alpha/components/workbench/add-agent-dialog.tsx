"use client"

// Adding a custom agent to a device (`aa.v3.Agents/add_custom`):
// supports both ACP (adapted to AAP) and Native AAP over stdio, editable collision-free Agent ID,
// command + args, write-only environment variables, and explicit enable toggle.
import { useState } from "react"
import { LoaderCircleIcon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { EnvEditor, hasEnvChanges, NO_ENV_CHANGES } from "@/components/workbench/env-editor"
import { Card, Row } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { slugAgentId, type DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import type { AgentEntry, DeviceRecord } from "@/lib/types/v3"
import { splitArgs } from "@/lib/workbench/args"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export function AddAgentDialog({
  open,
  onOpenChange,
  ...props
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  onAdded: (entry: AgentEntry) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(680px,calc(100dvh-6rem))] flex-col gap-0 p-0 sm:max-w-xl">
        {open && <AddAgentBody {...props} />}
      </DialogContent>
    </Dialog>
  )
}

function AddAgentBody({
  tunnelManager,
  device,
  onAdded,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  onAdded: (entry: AgentEntry) => void
}) {
  const { t } = useI18n()
  const hideModelCredentials = useModelCredentialsRestricted()
  const [name, setName] = useState("")
  const [agentId, setAgentId] = useState("")
  const [idTouched, setIdTouched] = useState(false)
  const [protocol, setProtocol] = useState<"acp" | "aap">("acp")
  const [command, setCommand] = useState("")
  const [env, setEnv] = useState(NO_ENV_CHANGES)
  const [enableNow, setEnableNow] = useState(false)
  const [pending, setPending] = useState(false)

  const words = splitArgs(command)
  const effectiveId = (idTouched ? agentId : slugAgentId(name)).trim()
  const idValid = effectiveId.length > 0 && AGENT_ID_RE.test(effectiveId)

  const add = async () => {
    if (!tunnelManager || !device) return
    if (!idValid) {
      toast.error(t("addAgent.idInvalid"))
      return
    }
    setPending(true)
    try {
      onAdded(
        await tunnelManager.addAgent(device, {
          agent_id: effectiveId,
          name: name.trim(),
          protocol,
          command: words[0] ?? "",
          args: words.slice(1),
          ...(hasEnvChanges(env) ? { env: env.set } : {}),
          enabled: enableNow,
        })
      )
    } catch (err) {
      const info = inspectRpcError(err)
      toast.error(
        info.reason === "agent_exists"
          ? t("addAgent.idExists")
          : info.reason === "invalid_agent_id"
            ? t("addAgent.idInvalid")
            : info.reason === "agent_name_taken"
              ? t("addAgent.nameTaken")
              : info.reason === "command_not_found"
                ? t("addAgent.commandNotFound", { command: words[0] ?? "" })
                : info.message
      )
      setPending(false)
    }
  }

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(e) => {
        e.preventDefault()
        if (name.trim() && words.length > 0 && idValid && !pending) void add()
      }}
    >
      <DialogHeader className="border-b border-border px-6 py-4 text-left">
        <DialogTitle>{t("addAgent.title")}</DialogTitle>
        <DialogDescription>{t("addAgent.desc")}</DialogDescription>
      </DialogHeader>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <Card>
          <div className="space-y-1.5 py-3">
            <label className="text-sm text-foreground" htmlFor="add-agent-name">
              {t("addAgent.name")}
            </label>
            <Input
              id="add-agent-name"
              value={name}
              onChange={(e) => {
                const next = e.target.value
                setName(next)
                if (!idTouched) setAgentId(next.trim() ? slugAgentId(next) : "")
              }}
              maxLength={80}
              autoComplete="off"
              autoFocus
            />
          </div>
          <div className="space-y-1.5 py-3">
            <label className="text-sm text-foreground" htmlFor="add-agent-id">
              {t("addAgent.id")}
            </label>
            <Input
              id="add-agent-id"
              value={idTouched ? agentId : name.trim() ? slugAgentId(name) : ""}
              onChange={(e) => {
                setIdTouched(true)
                setAgentId(e.target.value)
              }}
              placeholder="my-agent"
              className="font-mono text-sm"
              spellCheck={false}
              autoComplete="off"
              maxLength={64}
            />
            <p className="text-xs text-muted-foreground">{t("addAgent.idHint")}</p>
          </div>
          <div className="space-y-1.5 py-3">
            <span className="block text-sm text-foreground">{t("addAgent.protocol")}</span>
            <Tabs value={protocol} onValueChange={(v) => setProtocol(v === "aap" ? "aap" : "acp")}>
              <TabsList variant="pill">
                <TabsTrigger value="acp">{t("addAgent.protocolAcp")}</TabsTrigger>
                <TabsTrigger value="aap">{t("addAgent.protocolAap")}</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>
          <div className="space-y-1.5 py-3">
            <label className="text-sm text-foreground" htmlFor="add-agent-command">
              {t("addAgent.command")}
            </label>
            <Input
              id="add-agent-command"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder={protocol === "aap" ? "my-aap-agent --stdio" : "my-agent --acp"}
              className="font-mono text-sm"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          {!hideModelCredentials && <EnvEditor saved={[]} draft={env} onDraft={setEnv} />}
          <Row label={t("addAgent.enableNow")}>
            <Switch
              checked={enableNow}
              onCheckedChange={(v) => setEnableNow(Boolean(v))}
              aria-label={t("addAgent.enableNow")}
            />
          </Row>
        </Card>
      </div>
      <div className="flex items-center justify-end border-t border-border px-6 py-3">
        <Button
          type="submit"
          size="sm"
          disabled={!name.trim() || words.length === 0 || !idValid || pending || device?.presence !== "online"}
        >
          {pending && <LoaderCircleIcon className="size-3.5 animate-spin" />}
          {t("addAgent.add")}
        </Button>
      </div>
    </form>
  )
}
