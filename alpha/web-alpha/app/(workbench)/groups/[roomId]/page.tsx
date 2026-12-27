"use client"

import { GroupRoom } from "@/components/groups/group-room"
import { useRouteParams } from "@/lib/platform/route-params"

export default function RoomPage() {
  const { roomId } = useRouteParams<{ roomId: string }>("/groups/[roomId]")
  return <GroupRoom roomId={roomId} />
}
