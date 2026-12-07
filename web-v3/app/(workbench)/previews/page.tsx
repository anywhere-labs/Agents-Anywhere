"use client"

import { Suspense, useMemo } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { RadioIcon } from "lucide-react"

import { EmptyState, PageContainer, PageHeader } from "@/components/console/page-header"
import { useI18n } from "@/components/i18n-provider"
import { FullPageSpinner } from "@/components/spinner"
import { Badge } from "@/components/ui/badge"
import { ProgressiveBlur } from "@/components/ui/progressive-blur"
import { DevicePreviewsPanel } from "@/components/workbench/device-previews-panel"
import { DeviceStatusIcon, isDeviceEncrypted } from "@/components/workbench/device-status"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"

function PreviewsPageInner() {
  const { t } = useI18n()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { devices, deviceTrusts, isLocalDevice, tunnelManager } = useWorkbench()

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

  const tunnelDevice = useMemo(
    () =>
      selectedDevice
        ? {
            id: selectedDevice.id,
            mode_hint: selectedDevice.mode_hint,
            presence: selectedDevice.presence,
          }
        : null,
    [selectedDevice]
  )

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <ProgressiveBlur direction="top" className="z-10 hidden md:block" />
      <div className="min-h-0 flex-1 overflow-y-auto scroll-pt-18">
        <PageContainer className="max-w-4xl pt-16 pb-10 md:pt-20">
          <PageHeader title={t("previews.pageTitle")} description={t("previews.pageDesc")} />

          {orderedDevices.length === 0 || !selectedDevice || !tunnelDevice ? (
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
