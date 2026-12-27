"use client"

import { GroupRoomView } from "@/components/groups/group-room-view"
import { useRouteParams } from "@/lib/platform/route-params"

export default function GroupRoomPage() {
  const { roomId } = useRouteParams<{ roomId: string }>("/groups/[roomId]")
  return <GroupRoomView key={roomId} roomId={roomId} />
}
