import { CopyButton } from "@/components/copy-button"
import { cn } from "@/lib/utils"

/** A labelled value to copy into another service's or app's settings. */
export function CopyableValue({
  label,
  value,
  copyLabel,
  copyFailedLabel,
  className,
}: {
  label: string
  value: string
  copyLabel?: string
  copyFailedLabel?: string
  className?: string
}) {
  return (
    <div className={cn("flex flex-col gap-1.5 rounded-xl bg-background px-4 py-3", className)}>
      <p className="text-sm text-muted-foreground">{label}</p>
      <div className="flex items-center justify-between gap-2">
        <code className="min-w-0 flex-1 font-mono text-sm break-all">{value}</code>
        <CopyButton
          value={value}
          copyLabel={copyLabel}
          copyFailedLabel={copyFailedLabel}
        />
      </div>
    </div>
  )
}
