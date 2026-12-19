"use client"

import * as React from "react"
import { useFieldId } from "@/components/field"
import { cn } from "@/lib/utils"

function Textarea({ className, id, ...props }: React.ComponentProps<"textarea">) {
  const fieldId = useFieldId(id)
  return (
    <textarea
      id={fieldId}
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full resize-none rounded-2xl border border-input bg-input/30 px-3 py-3 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 pointer-coarse:text-base",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
