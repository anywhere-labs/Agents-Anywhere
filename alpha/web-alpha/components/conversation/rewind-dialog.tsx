"use client"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
type Target = { id: string; content?: string; filesRestorable?: boolean }
export function RewindDialog({
  rewindTarget,
  setRewindTarget,
  rewindFiles,
  setRewindFiles,
  runRewind,
}: {
  rewindTarget: Target | null
  setRewindTarget: (target: null) => void
  rewindFiles: boolean
  setRewindFiles: (next: boolean) => void
  runRewind: (target: Target, mode: "both" | "conversation") => void
}) {
  const { t } = useI18n()
  return (
    <Dialog
      open={rewindTarget !== null}
      onOpenChange={(open) => {
        if (!open) setRewindTarget(null)
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {rewindTarget?.content ? t("conv.regenerateTitle") : t("conv.rewindTitle")}
          </DialogTitle>
          <DialogDescription>
            {rewindTarget?.content ? t("conv.regenerateDesc") : t("conv.rewindDesc")}
          </DialogDescription>
        </DialogHeader>
        {rewindTarget?.filesRestorable && (
          <label className="flex items-start gap-2.5 rounded-2xl bg-card px-3.5 py-3 text-sm cursor-pointer">
            <input
              type="checkbox"
              checked={rewindFiles}
              onChange={(e) => setRewindFiles(e.target.checked)}
              className="mt-1 size-4 accent-foreground"
            />
            <span className="min-w-0 space-y-0.5">
              <span className="block font-medium text-foreground">{t("aap.rewindFilesOption")}</span>
              <span className="block text-xs text-muted-foreground">{t("aap.rewindFilesHint")}</span>
            </span>
          </label>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => setRewindTarget(null)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant={rewindTarget?.content ? "default" : "destructive"}
            onClick={() => {
              const target = rewindTarget
              const mode = target?.filesRestorable && rewindFiles ? "both" : "conversation"
              setRewindTarget(null)
              if (target) runRewind(target, mode)
            }}
          >
            {rewindTarget?.content ? t("conv.regenerate") : t("conv.rewind")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
