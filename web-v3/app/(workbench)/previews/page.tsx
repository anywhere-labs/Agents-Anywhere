"use client"

import { Suspense, useMemo } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { CircleAlertIcon, LoaderCircleIcon, RadioIcon, RefreshCwIcon } from "lucide-react"

import { EmptyState, PageContainer, PageHeader } from "@/components/console/page-header"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { DevicePreviewsPanel } from "@/components/workbench/device-previews-panel"
import { DeviceProblemIcon, DeviceStatusIcon, isDeviceEncrypted } from "@/components/workbench/device-status"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

function PreviewsPageInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { devices, devicesLoaded, deviceTrusts, isLocalDevice, tunnelManager, meshError, retryMesh } = useWorkbench()

  const requestedId = searchParams.get("device")

  const orderedDevices = useMemo(() => {
    return [...devices].sort((a, b) => {
      const aLocal = isLocalDevice(a.id) ? 0 : 1
      const bLocal = isLocalDevice(b.id) ? 0 : 1
      if (aLocal !== bLocal) return aLocal - bLocal
      const aOnline = a.presence === "online" ? 0 : 1
      const bOnline = b.presence === "online" ? 0 : 1
      if (aOnline !== bOnline) return aOnline - bOnline
      return a.name.localeCompare(b.name)
    })
  }, [devices, isLocalDevice])

  const selectedDevice = useMemo(() => {
    if (requestedId) {
      const exact = orderedDevices.find((d) => d.id === requestedId)
      if (exact) return exact
    }
    return orderedDevices[0] ?? null
  }, [orderedDevices, requestedId])

  // Keep tunnelDevice referentially stable across 20 s presence heartbeats so watchPreviews doesn't tear down.
  const selectedId = selectedDevice?.id ?? null
  const selectedModeHint = selectedDevice?.mode_hint ?? null
  const selectedPresence = selectedDevice?.presence ?? null
  const selectedE2eKey = selectedDevice?.e2e_public_key_hint ?? null
  const tunnelDevice = useMemo(
    () =>
      selectedId && selectedModeHint && selectedPresence
        ? {
            id: selectedId,
            mode_hint: selectedModeHint,
            presence: selectedPresence,
            e2e_public_key_hint: selectedE2eKey,
          }
        : null,
    [selectedId, selectedModeHint, selectedPresence, selectedE2eKey]
  )

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" variant="compact" layers={2} className="z-10 hidden md:block" />
      <div
        data-soft-edge-scroller=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable_both-edges] scroll-pt-18 pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)]"
      >
        <PageContainer className="max-w-4xl pt-20 pb-10">
          <PageHeader title={t("previews.pageTitle")} description={t("previews.pageDesc")} />

          {!devicesLoaded && orderedDevices.length === 0 ? (
            meshError ? (
              <EmptyState
                icon={CircleAlertIcon}
                title={t("devices.listLoadFailed")}
                description={meshError}
                action={
                  <Button type="button" variant="outline" size="sm" onClick={retryMesh}>
                    <RefreshCwIcon className="size-3.5" />
                    {t("wb.retry")}
                  </Button>
                }
              />
            ) : (
              <div className="flex items-center justify-center gap-2 py-20 text-sm text-muted-foreground">
                <LoaderCircleIcon className="size-4 animate-spin" />
                <span>{t("common.loading")}</span>
              </div>
            )
          ) : orderedDevices.length === 0 || !selectedDevice || !tunnelDevice ? (
            <EmptyState
              icon={RadioIcon}
              title={t("previews.noDevicesTitle")}
              description={t("previews.noDevicesDesc")}
            />
          ) : (
            <div className="space-y-6">
              {orderedDevices.length > 1 && (
                <div
                  role="tablist"
                  aria-label={t("previews.selectDevice")}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {orderedDevices.map((d) => {
                    const active = d.id === selectedDevice.id
                    const local = isLocalDevice(d.id)
                    return (
                      <button
                        key={d.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() =>
                          router.replace(`/previews?device=${encodeURIComponent(d.id)}`, {
                            scroll: false,
                          })
                        }
                        className={cn(
                          "inline-flex h-9 items-center gap-2 rounded-full px-3.5 text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:outline-none",
                          active
                            ? "bg-secondary font-medium text-foreground"
                            : "bg-card text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                        )}
                      >
                        <DeviceStatusIcon device={d} />
                        <span className="max-w-40 truncate">{d.name}</span>
                        <DeviceProblemIcon device={d} />
                        {local && (
                          <Badge variant="outline" className="h-5 px-1.5 text-[10px]">
                            {t("previews.localDeviceBadge")}
                          </Badge>
                        )}
                      </button>
                    )
                  })}
                </div>
              )}

              <DevicePreviewsPanel
                key={selectedDevice.id}
                tunnelManager={tunnelManager}
                device={tunnelDevice}
                online={selectedDevice.presence === "online"}
                encrypted={isDeviceEncrypted(selectedDevice, deviceTrusts[selectedDevice.id])}
              />
            </div>
          )}
        </PageContainer>
      </div>
    </div>
  )
}

export default function PreviewsPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <PreviewsPageInner />
    </Suspense>
  )
}
