"use client"
import { SessionWorkspace } from "@/components/conversation/session-workspace"
import { useGroups } from "@/components/groups/group-host"
import { useRouteParams } from "@/lib/platform/route-params"

export default function SessionWorkspacePage() {
  const { deviceId, sessionId } = useRouteParams<{ deviceId: string; sessionId: string }>(
    "/sessions/[deviceId]/[sessionId]"
  )
  const groups = useGroups()
  return (
    <SessionWorkspace
      deviceId={deviceId}
      sessionId={sessionId}
      createGroup={
        groups
          ? (title, agent, device) =>
              groups.start({ id: sessionId, device_id: deviceId, title, agent, device })
          : undefined
      }
    />
  )
}
