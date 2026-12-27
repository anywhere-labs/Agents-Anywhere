"use client"

import { MessagesSquareIcon } from "lucide-react"
import { AgentIcon } from "@/components/workbench/agent-icon"
import type { Member } from "@/lib/groups/model"
import { cn } from "@/lib/utils"

export type GroupMemberSummary = Pick<Member, "id" | "kind" | "agent" | "display_name">

// Use the same member order in the sidebar and the conversation header.
export function GroupMark({
  members,
  className,
}: {
  members: readonly GroupMemberSummary[]
  className?: string
}) {
  const agents = members.filter((m) => m.kind === "agent" && m.agent).slice(0, 4)
  return (
    <span
      aria-hidden
      data-group-mark={agents.length}
      className={cn("relative grid size-6 shrink-0 grid-cols-2 grid-rows-2 gap-0.5", className)}
    >
      {!agents.length && <MessagesSquareIcon className="absolute inset-0 size-full!" />}
      {agents.map((m, i) => (
        <AgentIcon
          key={m.id}
          agent={m.agent!}
          name={m.display_name}
          className={cn(
            "size-full!",
            agents.length === 1 && "col-span-2 row-span-2",
            agents.length === 2 && "absolute size-[55%]!",
            agents.length === 2 && (i ? "right-0 bottom-0" : "top-0 left-0"),
            agents.length === 3 && i === 2 && "col-span-2 justify-self-center w-auto!"
          )}
        />
      ))}
    </span>
  )
}
