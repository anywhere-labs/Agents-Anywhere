"use client"

// Each agent's monochrome vector mark (`agent-icon-store.ts` dynamic cache + `agent-marks.ts` built-ins),
// rendered in `currentColor` so it adapts to dark/light themes; an unknown agent falls back to its initial
// in a rounded square.
import { useEffect, useSyncExternalStore } from "react"
import type * as React from "react"

import { cn } from "@/lib/utils"
import { agentIconStore, resolveAgentMark } from "@/lib/workbench/agent-icon-store"

const getServerIconSnapshot = () => 0

export function AgentIcon({
  agent,
  name,
  iconHash,
  deviceId,
  className,
  ...props
}: {
  agent: string
  name?: string
  iconHash?: string
  deviceId?: string
} & Omit<React.SVGProps<SVGSVGElement>, "name">) {
  // Subscribe to dynamic icon arrivals with a constant `0` server snapshot (0 SSR hydration warnings).
  useSyncExternalStore(agentIconStore.subscribe, agentIconStore.getSnapshot, getServerIconSnapshot)
  useEffect(() => {
    void agentIconStore.hydrateFromIdb()
  }, [])

  const mark = resolveAgentMark(agent, iconHash, deviceId)
  if (mark) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox={mark.viewBox}
        fill="currentColor"
        aria-hidden="true"
        className={cn("size-4 shrink-0", className)}
        {...props}
      >
        {mark.shapes.map((shape, i) =>
          typeof shape === "string" ? (
            <path key={i} d={shape} />
          ) : (
            <path
              key={i}
              d={shape.d}
              fillRule={shape.evenOdd ? "evenodd" : undefined}
              opacity={shape.opacity}
              {...(shape.stroke
                ? {
                    fill: "none",
                    stroke: "currentColor",
                    strokeWidth: shape.stroke,
                    strokeLinecap: "round" as const,
                    strokeLinejoin: "round" as const,
                  }
                : {})}
            />
          )
        )}
      </svg>
    )
  }
  const initial = (name || agent).trim().charAt(0).toUpperCase() || "?"
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={cn("size-4 shrink-0", className)}
      {...props}
    >
      <rect x="1.5" y="1.5" width="21" height="21" rx="6" fill="none" stroke="currentColor" strokeWidth="2" />
      <text x="12" y="16.6" textAnchor="middle" fontSize="13" fontWeight="600" fill="currentColor" fontFamily="inherit">
        {initial}
      </text>
    </svg>
  )
}
