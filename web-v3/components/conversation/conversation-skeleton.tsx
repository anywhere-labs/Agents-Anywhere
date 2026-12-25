"use client"

// Calm conversation loading skeleton mimicking AA's right-aligned user pill/bubble and left-aligned
// assistant prose + subtle step cards. Shown while connecting or pre-filling the initial viewport
// (> 1 page) so entering a conversation never flashes an empty void or half-filled 1-turn jump.
import { useI18n } from "@/components/i18n-provider"
import { Skeleton } from "@/components/ui/skeleton"
import { cn } from "@/lib/utils"

export function ConversationSkeleton({ className }: { className?: string }) {
  const { t } = useI18n()
  return (
    <div
      role="status"
      aria-live="polite"
      data-slot="conversation-skeleton"
      className={cn("mx-auto flex w-full max-w-3xl flex-col gap-7 py-6", className)}
    >
      <span className="sr-only">{t("common.loading")}</span>

      {/* Turn 1 */}
      <div className="flex flex-col gap-5" aria-hidden="true">
        <div className="flex justify-end">
          <Skeleton className="h-10 w-56 rounded-full" />
        </div>
        <div className="space-y-2.5 pr-10">
          <Skeleton className="h-3.5 w-32 rounded-full opacity-70" />
          <Skeleton className="h-4 w-full max-w-[92%] rounded-md" />
          <Skeleton className="h-4 w-full max-w-[78%] rounded-md" />
          <Skeleton className="h-4 w-56 rounded-md" />
        </div>
      </div>

      {/* Turn 2 */}
      <div className="flex flex-col gap-5" aria-hidden="true">
        <div className="flex justify-end">
          <Skeleton className="h-16 w-72 rounded-3xl" />
        </div>
        <div className="space-y-3 pr-8">
          <Skeleton className="h-3.5 w-44 rounded-full opacity-70" />
          <Skeleton className="h-24 w-full rounded-2xl" />
          <div className="space-y-2">
            <Skeleton className="h-4 w-full max-w-[88%] rounded-md" />
            <Skeleton className="h-4 w-full max-w-[64%] rounded-md" />
          </div>
        </div>
      </div>

      {/* Turn 3 */}
      <div className="flex flex-col gap-5" aria-hidden="true">
        <div className="flex justify-end">
          <Skeleton className="h-10 w-44 rounded-full" />
        </div>
        <div className="space-y-2.5 pr-12">
          <Skeleton className="h-4 w-full max-w-[84%] rounded-md" />
          <Skeleton className="h-4 w-64 rounded-md" />
        </div>
      </div>
    </div>
  )
}
