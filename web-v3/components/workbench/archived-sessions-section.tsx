"use client"

// Settings › Archived conversations: the conversations a user moved out of the sidebar and device lists. v3 keeps a
// conversation on the device it belongs to, so archiving is the way to retire one from the lists; this section is the
// place that brings it back.

import { useState } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { useWorkbench } from "@/lib/state/workbench-context"
import { agentLabel } from "@/lib/workbench/tree"

export function ArchivedSessionsSection() {
  const { t } = useI18n()
  const { archivedSessions, devices, setSessionArchived } = useWorkbench()
  const [pendingId, setPendingId] = useState<string | null>(null)

  const restore = async (deviceId: string, sessionId: string) => {
    setPendingId(sessionId)
    try {
      await setSessionArchived(deviceId, sessionId, false)
      toast.success(t("settings.archivedRestored"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setPendingId(null)
    }
  }

  return (
    <Group description={t("settings.archivedDesc")}>
      {archivedSessions.length === 0 ? (
        <Note>{t("settings.archivedEmpty")}</Note>
      ) : (
        <Card>
          {archivedSessions.map((s) => {
            const device = devices.find((d) => d.id === s.device_id)
            const online = device?.presence === "online"
            return (
              <Row
                key={`${s.device_id}:${s.id}`}
                label={s.title || t("wb.untitled")}
                hint={`${agentLabel(s.agent)} · ${device?.name ?? s.device_id}`}
              >
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!online || pendingId === s.id}
                  title={online ? undefined : t("settings.archivedOffline")}
                  onClick={() => void restore(s.device_id, s.id)}
                >
                  {t("settings.archivedRestore")}
                </Button>
              </Row>
            )
          })}
        </Card>
      )}
    </Group>
  )
}
