"use client"

import { MessagesSquareIcon } from "lucide-react"
import { AgentIcon } from "@/components/workbench/agent-icon"
import type { Member } from "@/lib/groups/model"
import { cn } from "@/lib/utils"

export type GroupMemberSummary = Pick<Member, "id" | "kind" | "agent" | "display_name">

// The sidebar identifies a room by its first four distinct agent kinds, in roster order.
export function GroupMark({
  members,
  className,
}: {
  members: readonly GroupMemberSummary[]
  className?: string
}) {
  const agents = new Map<string, string>()
  for (const { kind, agent, display_name } of members) {
    if (kind !== "agent" || !agent || agents.has(agent)) continue
    agents.set(agent, display_name)
    if (agents.size === 4) break
  }
  return (
    <span
      aria-hidden
      data-group-mark={agents.size}
      className={cn("relative grid size-6 shrink-0 grid-cols-2 grid-rows-2 gap-0.5", className)}
    >
      {!agents.size && (
        <MessagesSquareIcon strokeWidth={1.6} className="absolute inset-0 m-auto size-[80%]!" />
      )}
      {Array.from(agents, ([agent, name], i) => (
        <AgentIcon
          key={agent}
          agent={agent}
          name={name}
          className={cn(
            "size-full!",
            // Cut out the badge's footprint so the actual sidebar surface shows through.
            agents.size === 1 &&
              "absolute top-0 left-0 size-[72%]! mask-[radial-gradient(circle_at_107%_107%,transparent_29%,currentColor_31%)]",
            agents.size === 2 && "absolute size-[55%]!",
            agents.size === 2 && (i === 0 ? "bottom-0 left-0" : "top-0 right-0"),
            agents.size === 3 && "absolute size-[48%]!",
            agents.size === 3 && ["top-0 left-1/2 -translate-x-1/2", "bottom-0 left-0", "right-0 bottom-0"][i]
          )}
        />
      ))}
      {agents.size === 1 && (
        <MessagesSquareIcon strokeWidth={2.4} className="absolute right-0 bottom-0 size-[46%]!" />
      )}
    </span>
  )
}
