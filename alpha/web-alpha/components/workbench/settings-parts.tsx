// The pieces settings are built from (the settings dialog, an agent's settings): a titled group, a card of rows, a row
// with its label and hint on the left and its control on the right, and a quiet note.
import type * as React from "react"

import { cn } from "@/lib/utils"

export function Group({ title, description, action, children }: { title?: string; description?: React.ReactNode; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-2.5">
      {(title || description || action) && (
        <div className="space-y-1">
          {(title || action) && (
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
              {title && <h3 className="min-w-0 text-sm font-medium text-foreground">{title}</h3>}
              {action && <div className="ml-auto flex shrink-0 items-center gap-1.5">{action}</div>}
            </div>
          )}
          {description && <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>}
        </div>
      )}
      {children}
    </section>
  )
}

export function Card({ className, children }: { className?: string; children: React.ReactNode }) {
  return <div className={cn("divide-y divide-border rounded-2xl bg-card px-4", className)}>{children}</div>
}

export function Row({ label, hint, children }: { label: React.ReactNode; hint?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <div className="min-w-[min(12rem,100%)] flex-1">
        <div className="text-sm text-foreground">{label}</div>
        {hint && <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{hint}</p>}
      </div>
      {children !== undefined && <div className="flex max-w-full flex-wrap items-center gap-2">{children}</div>}
    </div>
  )
}

export function Note({ children }: { children: React.ReactNode }) {
  return <p className="py-4 text-sm text-muted-foreground">{children}</p>
}
