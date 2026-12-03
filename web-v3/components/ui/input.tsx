"use client"

import * as React from "react"
import { Input as InputPrimitive } from "@base-ui/react/input"
import { useFieldId } from "@/components/field"
import { cn } from "@/lib/utils"

function Input({ className, type, id, ...props }: React.ComponentProps<"input">) {
  const fieldId = useFieldId(id)
  return (
    <InputPrimitive
      id={fieldId}
      type={type}
      data-slot="input"
      className={cn(
        "h-9 w-full min-w-0 rounded-full border border-input bg-input/30 px-4 py-1 text-sm transition-colors outline-none file:inline-flex file:h-7 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-[3px] aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 pointer-coarse:text-base",
        className
      )}
      {...props}
    />
  )
}

export { Input }
