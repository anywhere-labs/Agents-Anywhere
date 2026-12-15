"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
  WaypointsIcon,
  WifiIcon,
  XIcon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { PendingPairingsList } from "@/components/desktop/pending-pairings-list"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { resolveDeviceColor } from "@/components/workbench/device-status"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import type { DeviceTunnelManager, LanRelayedPeerInfo, TunnelDeviceTarget } from "@/lib/mesh/device-tunnel"
import {
  getDesktopBridge,
  type LanPairedClientInfo,
  type LanPeerInfo,
  type LanStatus,
  type LocalAdminLanPairingQr,
} from "@/lib/platform/desktop"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"

function endpointKindBadge(
  kind: "lan" | "vpn" | "mdns" | "custom",
  t: ReturnType<typeof useI18n>["t"]
): { label: string; variant: "secondary" | "outline"; className?: string } {
  if (kind === "vpn") {
    return {
      label: t("lan.endpointKindVpn"),
      variant: "secondary",
      className: "bg-series-1/15 text-series-1",
    }
  }
  if (kind === "custom") return { label: t("lan.endpointKindCustom"), variant: "secondary" }
  if (kind === "mdns") return { label: t("lan.endpointKindMdns"), variant: "outline" }
  return { label: t("lan.endpointKindLan"), variant: "secondary" }
}

function formatPlatformLabel(platform: string | null | undefined): string {
  switch ((platform ?? "").toLowerCase()) {
    case "ios":
      return "iOS"
    case "android":
      return "Android"
    case "macos":
    case "darwin":
      return "macOS"
    case "windows":
    case "win32":
      return "Windows"
    case "linux":
      return "Linux"
    case "desktop":
      return "Desktop"
    default:
      return platform || "—"
  }
}

function QrCodeBox({ uri }: { uri: string }) {
  const svg = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(uri, "L")
      return buildQrSvgPath(matrix, 3)
    } catch {
      return null
    }
  }, [uri])

  if (!svg) return null
  return (
    <div className="flex size-40 shrink-0 items-center justify-center rounded-xl bg-white p-2.5 shadow-xs ring-1 ring-border/60">
      <svg
        viewBox={`0 0 ${svg.viewBoxSize} ${svg.viewBoxSize}`}
        className="size-full text-black"
        shapeRendering="crispEdges"
        role="img"
        aria-label="LAN Pairing QR Code"
      >
        <path d={svg.pathData} fill="currentColor" />
      </svg>
    </div>
  )
}

export function DeviceLanSettings({ active }: { active: boolean }) {
  const { t } = useI18n()
  const { refreshDesktopState, refreshLanPeers } = useWorkbench()
  const { openAddLanDevice } = useWorkbenchUi()
  const bridge = getDesktopBridge()

  const [status, setStatus] = useState<LanStatus | null>(null)
  const [clients, setClients] = useState<LanPairedClientInfo[]>([])
  const [peers, setPeers] = useState<LanPeerInfo[]>([])
  const [qr, setQr] = useState<LocalAdminLanPairingQr | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [qrLoading, setQrLoading] = useState(false)
  const [copiedUri, setCopiedUri] = useState(false)

  // Local editable fields for port / custom endpoints
  const [portDraft, setPortDraft] = useState("17420")
  const [customDraft, setCustomDraft] = useState("")
  const [revokeClientTarget, setRevokeClientTarget] = useState<LanPairedClientInfo | null>(null)
  const [removePeerTarget, setRemovePeerTarget] = useState<LanPeerInfo | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const refreshQr = useCallback(async () => {
    if (!bridge?.lan) return
    setQrLoading(true)
    try {
      const next = await bridge.lan.createPairingQr(300)
      setQr(next)
    } catch {
      setQr(null)
    } finally {
      setQrLoading(false)
    }
  }, [bridge])

  const loadAll = useCallback(async () => {
    if (!bridge?.lan) {
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError(null)
    try {
      const [st, cl, pl] = await Promise.all([
        bridge.lan.status(),
        bridge.lan.listPairedClients(),
        bridge.lan.listPeers(),
      ])
      setStatus(st)
      setPortDraft(String(st.port || 17420))
      setClients(cl.clients ?? [])
      setPeers(pl.peers ?? [])
      if (st.running) {
        void refreshQr()
      } else {
        setQr(null)
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [bridge, refreshQr])

  useEffect(() => {
    if (!active) return
    void loadAll()
  }, [active, loadAll])

  const applyPatch = async (
    patch: Parameters<NonNullable<NonNullable<typeof bridge>["lan"]>["updateSettings"]>[0],
    opts?: { refreshQrAfter?: boolean; toastOnSuccess?: boolean }
  ) => {
    if (!bridge?.lan) return
    setSaving(true)
    try {
      const next = await bridge.lan.updateSettings(patch)
      setStatus(next)
      setPortDraft(String(next.port || 17420))
      await refreshDesktopState().catch(() => undefined)
      if (next.running) {
        if (opts?.refreshQrAfter !== false) {
          void refreshQr()
        }
      } else {
        setQr(null)
      }
      if (opts?.toastOnSuccess) {
        toast.success(t("lan.saved"))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handlePortCommit = () => {
    if (!status) return
    const parsed = Number.parseInt(portDraft.trim(), 10)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      setPortDraft(String(status.port || 17420))
      return
    }
    if (parsed === status.port) return
    void applyPatch({ port: parsed }, { toastOnSuccess: true })
  }

  const handleToggleInterface = (ifaceName: string) => {
    if (!status) return
    const current = new Set(status.selected_interfaces)
    if (current.has(ifaceName)) current.delete(ifaceName)
    else current.add(ifaceName)
    const nextList = [...current]
    void applyPatch(
      {
        bind_mode: nextList.length > 0 ? "selected" : "all",
        selected_interfaces: nextList,
      },
      { toastOnSuccess: true }
    )
  }

  const handleAddCustomEndpoint = () => {
    if (!status) return
    const trimmed = customDraft.trim()
    if (!trimmed) return
    if (status.custom_endpoints.includes(trimmed)) {
      setCustomDraft("")
      return
    }
    const next = [...status.custom_endpoints, trimmed]
    setCustomDraft("")
    void applyPatch({ custom_endpoints: next }, { toastOnSuccess: true })
  }

  const handleRemoveCustomEndpoint = (ep: string) => {
    if (!status) return
    const next = status.custom_endpoints.filter((x) => x !== ep)
    void applyPatch({ custom_endpoints: next }, { toastOnSuccess: true })
  }

  const handleCopyUri = async () => {
    if (!qr?.uri) return
    try {
      await navigator.clipboard.writeText(qr.uri)
      setCopiedUri(true)
      toast.success(t("lan.qrCopied"))
      setTimeout(() => setCopiedUri(false), 1800)
    } catch {
      // ignore
    }
  }

  const handleRevokeClient = async () => {
    if (!bridge?.lan || !revokeClientTarget) return
    setBusyId(revokeClientTarget.client_pub_key)
    try {
      await bridge.lan.revokePairedClient(revokeClientTarget.client_pub_key)
      setClients((prev) => prev.filter((c) => c.client_pub_key !== revokeClientTarget.client_pub_key))
      toast.success(t("lan.pairedClientRevoked", { name: revokeClientTarget.client_label }))
      setRevokeClientTarget(null)
      await refreshDesktopState().catch(() => undefined)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleTogglePeerRelay = async (peer: LanPeerInfo, next: boolean) => {
    if (!bridge?.lan) return
    setBusyId(peer.peer_device_id)
    try {
      const updated = await bridge.lan.updatePeer({
        peer_device_id: peer.peer_device_id,
        allow_relay: next,
      })
      setPeers((prev) => prev.map((p) => (p.peer_device_id === updated.peer_device_id ? updated : p)))
      await refreshLanPeers()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  const handleRemovePeer = async () => {
    if (!bridge?.lan || !removePeerTarget) return
    setBusyId(removePeerTarget.peer_device_id)
    try {
      await bridge.lan.removePeer(removePeerTarget.peer_device_id)
      setPeers((prev) => prev.filter((p) => p.peer_device_id !== removePeerTarget.peer_device_id))
      toast.success(t("lan.peerRemoved", { name: removePeerTarget.name }))
      setRemovePeerTarget(null)
      await refreshLanPeers()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
        <LoaderCircleIcon className="size-4 animate-spin" />
        <span>{t("common.loading")}</span>
      </div>
    )
  }

  if (loadError || !status) {
    return (
      <Card className="p-4">
        <p className="text-sm text-destructive">{loadError || t("lan.statusError")}</p>
        <Button size="sm" variant="outline" className="mt-3" onClick={() => void loadAll()}>
          <RefreshCwIcon className="size-3.5" />
          {t("wb.retry")}
        </Button>
      </Card>
    )
  }

  return (
    <div className="space-y-6">
      {/* Block 1: Allow Local Network Connections (default OFF) */}
      <div className="space-y-2.5">
        <Card>
          <Row label={t("lan.enableLabel")} hint={t("lan.enableHint")}>
            <Badge variant={status.running ? "success" : status.last_error ? "destructive" : "secondary"}>
              {status.running
                ? t("lan.statusRunning", { port: status.actual_port ?? status.port })
                : status.last_error
                  ? t("lan.statusError")
                  : t("lan.statusStopped")}
            </Badge>
            <Switch
              checked={status.enabled}
              disabled={saving}
              onCheckedChange={(checked) => void applyPatch({ enabled: checked })}
            />
          </Row>
          {status.last_error && (
            <div className="py-3 text-xs text-destructive">{status.last_error}</div>
          )}
        </Card>
      </div>

      {/* Pending manual LAN SAS approvals */}
      <PendingPairingsList onResolved={() => void loadAll()} />

      {/* QR code & Available endpoints when running */}
      {status.running && (
        <Group title={t("lan.qrTitle")}>
          <Card className="p-4">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
              {qr ? (
                <QrCodeBox uri={qr.uri} />
              ) : (
                <div className="flex size-40 shrink-0 items-center justify-center rounded-xl bg-muted/50 ring-1 ring-border/60">
                  {qrLoading ? (
                    <LoaderCircleIcon className="size-5 animate-spin text-muted-foreground" />
                  ) : (
                    <WifiIcon className="size-6 text-muted-foreground/50" />
                  )}
                </div>
              )}
              <div className="min-w-0 flex-1 space-y-3">
                <p className="text-xs leading-relaxed text-muted-foreground">{t("lan.qrHint")}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={!qr || qrLoading}
                    onClick={() => void handleCopyUri()}
                  >
                    {copiedUri ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
                    {copiedUri ? t("lan.qrCopied") : t("lan.qrCopyUri")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={qrLoading}
                    onClick={() => void refreshQr()}
                  >
                    <RefreshCwIcon className={cn("size-3.5", qrLoading && "animate-spin")} />
                    {t("lan.qrRefresh")}
                  </Button>
                </div>

                {status.endpoints.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    <p className="text-[11px] font-medium text-muted-foreground">{t("lan.endpointsTitle")}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {status.endpoints.map((ep) => {
                        const badge = endpointKindBadge(ep.kind, t)
                        return (
                          <span
                            key={`${ep.host}:${ep.port}`}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-muted/60 px-2 py-1 text-xs ring-1 ring-border/50"
                          >
                            <Badge variant={badge.variant} className={cn("px-1.5 py-0 text-[10px]", badge.className)}>
                              {badge.label}
                            </Badge>
                            <span className="font-mono text-[11px] text-foreground tabular-nums">
                              {ep.host}:{ep.port}
                            </span>
                          </span>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </Card>
        </Group>
      )}

      {/* Block 2: Allow Remote Access to Local Direct Devices (single switch per peer, default ON) */}
      <Group
        title={t("lan.remoteAccessTitle")}
        description={t("lan.remoteAccessDesc")}
        action={
          <Button type="button" size="xs" variant="ghost" onClick={openAddLanDevice}>
            <PlusIcon className="size-3.5" />
            {t("lan.addDevice")}
          </Button>
        }
      >
        <Card>
          {peers.length === 0 ? (
            <div className="py-4 text-xs text-muted-foreground">{t("lan.peersEmpty")}</div>
          ) : (
            peers.map((peer) => {
              const color = resolveDeviceColor(peer.peer_device_id, peer.device_color)
              const busy = busyId === peer.peer_device_id
              return (
                <div key={peer.peer_device_id} className="flex items-center justify-between gap-3 py-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <WifiIcon
                      className={cn(
                        "size-4 shrink-0",
                        peer.status === "online" ? color.textClass : "text-muted-foreground/45"
                      )}
                      strokeWidth={2.2}
                    />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{peer.name}</p>
                      <p className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                        {peer.active_endpoint ?? peer.last_good_endpoint ?? "—"}
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <Switch
                      checked={peer.allow_relay}
                      disabled={busy}
                      aria-label={peer.name}
                      onCheckedChange={(checked) => void handleTogglePeerRelay(peer, checked)}
                    />
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={busy}
                      aria-label={t("lan.peerRemove")}
                      onClick={() => setRemovePeerTarget(peer)}
                    >
                      <Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive" />
                    </Button>
                  </div>
                </div>
              )
            })
          )}
        </Card>
      </Group>

      {/* Block 3: Port, Network Interfaces & Custom Endpoints (shown when LAN listening is enabled) */}
      {status.enabled && (
        <Group title={t("lan.networkGroup")}>
          <Card>
            <Row label={t("lan.portLabel")} hint={t("lan.portHint")}>
              <Input
                value={portDraft}
                onChange={(e) => setPortDraft(e.target.value.replace(/[^0-9]/g, ""))}
                onBlur={handlePortCommit}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) handlePortCommit()
                }}
                disabled={saving}
                inputMode="numeric"
                className="h-8 w-24 text-right font-mono text-xs tabular-nums"
              />
            </Row>
            <Row label={t("lan.mdnsLabel")} hint={t("lan.mdnsHint")}>
              <Switch
                checked={status.mdns_enabled}
                disabled={saving}
                onCheckedChange={(checked) => void applyPatch({ mdns_enabled: checked })}
              />
            </Row>
            <div className="space-y-2.5 py-3.5">
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-medium text-foreground">{t("lan.bindModeLabel")}</p>
                <div className="inline-flex rounded-lg bg-muted/70 p-0.5 text-xs">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void applyPatch({ bind_mode: "all", selected_interfaces: [] }, { toastOnSuccess: true })}
                    className={cn(
                      "rounded-md px-2.5 py-1 transition-colors",
                      status.bind_mode === "all"
                        ? "bg-background font-medium text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t("lan.bindAll")}
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      const defaults =
                        status.selected_interfaces.length > 0
                          ? status.selected_interfaces
                          : status.interfaces.filter((i) => i.default_included).map((i) => i.name)
                      void applyPatch({ bind_mode: "selected", selected_interfaces: defaults })
                    }}
                    className={cn(
                      "rounded-md px-2.5 py-1 transition-colors",
                      status.bind_mode === "selected"
                        ? "bg-background font-medium text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {t("lan.bindSelected")}
                  </button>
                </div>
              </div>
              {status.bind_mode === "selected" && status.interfaces.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <p className="text-xs text-muted-foreground">{t("lan.selectInterfacesHint")}</p>
                  <div className="grid gap-1.5 sm:grid-cols-2">
                    {status.interfaces
                      .filter((i) => i.kind !== "virtual_bridge" || status.selected_interfaces.includes(i.name))
                      .map((iface) => {
                        const checked = status.selected_interfaces.includes(iface.name)
                        return (
                          <button
                            key={`${iface.name}:${iface.address}`}
                            type="button"
                            disabled={saving}
                            onClick={() => handleToggleInterface(iface.name)}
                            className={cn(
                              "flex items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs ring-1 transition-colors",
                              checked
                                ? "bg-primary/10 text-foreground ring-primary/40"
                                : "bg-background/60 text-muted-foreground ring-border/60 hover:bg-muted/60"
                            )}
                          >
                            <span className="min-w-0 truncate font-medium">{iface.label}</span>
                            <span className="ml-2 shrink-0 font-mono text-[11px] tabular-nums">{iface.address}</span>
                          </button>
                        )
                      })}
                  </div>
                </div>
              )}
            </div>
            <div className="space-y-2 py-3.5">
              <div>
                <p className="text-sm font-medium text-foreground">{t("lan.customEndpointsLabel")}</p>
                <p className="text-xs text-muted-foreground">{t("lan.customEndpointsHint")}</p>
              </div>
              <div className="flex items-center gap-2">
                <Input
                  value={customDraft}
                  onChange={(e) => setCustomDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) handleAddCustomEndpoint()
                  }}
                  placeholder={t("lan.customEndpointPlaceholder")}
                  disabled={saving}
                  className="h-8 flex-1 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={saving || !customDraft.trim()}
                  onClick={handleAddCustomEndpoint}
                >
                  <PlusIcon className="size-3.5" />
                  {t("lan.addCustomEndpoint")}
                </Button>
              </div>
              {status.custom_endpoints.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {status.custom_endpoints.map((ep) => (
                    <span
                      key={ep}
                      className="inline-flex items-center gap-1 rounded-lg bg-muted/60 px-2 py-1 font-mono text-xs ring-1 ring-border/50"
                    >
                      {ep}
                      <button
                        type="button"
                        onClick={() => handleRemoveCustomEndpoint(ep)}
                        className="text-muted-foreground hover:text-foreground"
                        aria-label={`Remove ${ep}`}
                      >
                        <XIcon className="size-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </Card>
        </Group>
      )}

      {/* Block 4: Paired inbound LAN clients (shown when enabled or when previously paired clients exist) */}
      {(status.enabled || clients.length > 0) && (
        <Group title={t("lan.pairedClientsTitle")}>
          <Card>
            {clients.length === 0 ? (
              <div className="py-4 text-xs text-muted-foreground">{t("lan.pairedClientsEmpty")}</div>
            ) : (
              clients.map((client) => {
                const busy = busyId === client.client_pub_key
                return (
                  <div key={client.client_pub_key} className="flex items-center justify-between gap-3 py-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{client.client_label}</p>
                      <p className="truncate text-xs text-muted-foreground">
                        {formatPlatformLabel(client.platform)} · {client.paired_at.slice(0, 10)}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => setRevokeClientTarget(client)}
                      >
                        {t("lan.pairedClientRevoke")}
                      </Button>
                    </div>
                  </div>
                )
              })
            )}
          </Card>
        </Group>
      )}

      <ConfirmDialog
        open={Boolean(revokeClientTarget)}
        onOpenChange={(o) => !o && setRevokeClientTarget(null)}
        title={t("lan.pairedClientRevokeTitle", { name: revokeClientTarget?.client_label ?? "" })}
        description={t("lan.pairedClientRevokeDesc")}
        confirmLabel={t("lan.pairedClientRevoke")}
        destructive
        pending={Boolean(busyId)}
        onConfirm={() => void handleRevokeClient()}
      />

      <ConfirmDialog
        open={Boolean(removePeerTarget)}
        onOpenChange={(o) => !o && setRemovePeerTarget(null)}
        title={t("lan.peerRemoveTitle", { name: removePeerTarget?.name ?? "" })}
        description={t("lan.peerRemoveDesc")}
        confirmLabel={t("lan.peerRemove")}
        destructive
        pending={Boolean(busyId)}
        onConfirm={() => void handleRemovePeer()}
      />
    </div>
  )
}

/**
 * Remote owner's view of an owned cloud host's Local Direct peers (`Device Settings › 本地直连`):
 * lists every local direct device attached to that host with its single remote-access toggle.
 */
export function RemoteHostLanSettings({
  active,
  device,
  deviceName,
  tunnelManager,
  online,
  unpaired,
}: {
  active: boolean
  device: TunnelDeviceTarget
  deviceName: string
  tunnelManager: DeviceTunnelManager | null
  online: boolean
  unpaired: boolean
}) {
  const { t } = useI18n()
  const { refreshCloudRelayedPeers } = useWorkbench()
  const [peers, setPeers] = useState<LanRelayedPeerInfo[]>([])
  const [supported, setSupported] = useState(true)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)

  const loadPeers = useCallback(async () => {
    if (!tunnelManager || !online || unpaired) {
      setLoading(false)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.listDeviceLanPeers(device, true)
      setSupported(res.supported)
      setPeers(res.peers)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [device, online, tunnelManager, unpaired])

  useEffect(() => {
    if (!active) return
    void loadPeers()
  }, [active, loadPeers])

  const handleToggle = async (peer: LanRelayedPeerInfo, allow: boolean) => {
    if (!tunnelManager) return
    setBusyId(peer.peer_device_id)
    try {
      const updated = await tunnelManager.setDeviceLanPeerRelay(device, peer.peer_device_id, allow)
      setPeers((prev) => prev.map((p) => (p.peer_device_id === updated.peer_device_id ? updated : p)))
      await refreshCloudRelayedPeers(device.id)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }

  if (unpaired) {
    return (
      <Card>
        <Note>{t("lan.remoteHostUnpaired", { host: deviceName })}</Note>
      </Card>
    )
  }

  if (!online) {
    return (
      <Card>
        <Note>{t("lan.remoteHostOffline", { host: deviceName })}</Note>
      </Card>
    )
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
        <LoaderCircleIcon className="size-4 animate-spin" />
        <span>{t("common.loading")}</span>
      </div>
    )
  }

  if (error) {
    return (
      <Card className="p-4">
        <p className="text-sm text-destructive">{error}</p>
        <Button size="sm" variant="outline" className="mt-3" onClick={() => void loadPeers()}>
          <RefreshCwIcon className="size-3.5" />
          {t("wb.retry")}
        </Button>
      </Card>
    )
  }

  if (!supported) {
    return (
      <Card>
        <Note>{t("lan.remoteHostUnavailable")}</Note>
      </Card>
    )
  }

  return (
    <div className="space-y-6">
      <Group title={t("lan.remoteAccessTitle")} description={t("lan.remoteAccessDesc")}>
        <Card>
          {peers.length === 0 ? (
            <div className="py-4 text-xs text-muted-foreground">{t("lan.peersEmpty")}</div>
          ) : (
            peers.map((peer) => {
              const color = resolveDeviceColor(peer.peer_device_id, peer.device_color)
              const busy = busyId === peer.peer_device_id
              return (
                <div key={peer.peer_device_id} className="flex items-center justify-between gap-3 py-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <WifiIcon
                      className={cn(
                        "size-4 shrink-0",
                        peer.status === "online" ? color.textClass : "text-muted-foreground/45"
                      )}
                      strokeWidth={2.2}
                    />
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium text-foreground">{peer.name}</p>
                      <p className="truncate font-mono text-[11px] text-muted-foreground tabular-nums">
                        {peer.active_endpoint ?? (peer.status === "online" ? t("devices.online") : t("devices.offline"))}
                      </p>
                    </div>
                  </div>
                  <Switch
                    checked={peer.allow_relay !== false}
                    disabled={busy}
                    aria-label={peer.name}
                    onCheckedChange={(checked) => void handleToggle(peer, checked)}
                  />
                </div>
              )
            })
          )}
        </Card>
      </Group>
      <p className="px-1 text-xs leading-relaxed text-muted-foreground">
        {t("lan.remoteHostLocalOnlyNote", { host: deviceName })}
      </p>
    </div>
  )
}

/**
 * Per-peer Local Direct connection controls rendered inside Device Settings › General when viewing a LAN/relayed device.
 */
export function LanPeerConnectionSection({
  device,
  onNavigateHostSettings,
  onRemoved,
}: {
  device: Pick<DeviceRecord, "id" | "lan_via_cloud" | "lan_relay_host_id" | "lan_relay_host_name">
  onNavigateHostSettings?: (hostDeviceId: string) => void
  onRemoved?: () => void
}) {
  const { t } = useI18n()
  const { lanPeers, refreshLanPeers } = useWorkbench()
  const bridge = getDesktopBridge()
  const peer = useMemo(
    () => lanPeers.find((p) => p.peer_device_id === device.id) ?? null,
    [lanPeers, device.id]
  )
  const [busy, setBusy] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)

  // Relayed device (via cloud account or LAN jump host): direct user to the relay host's Local Direct settings.
  if (device.lan_relay_host_id && device.lan_relay_host_name) {
    const hostId = device.lan_relay_host_id
    const hostName = device.lan_relay_host_name
    return (
      <Group title={t("lan.detailRelayedTitle", { host: hostName })}>
        <Card>
          <div className="space-y-3 py-3.5">
            <div className="flex items-start gap-2.5">
              {device.lan_via_cloud ? (
                <WaypointsIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" strokeWidth={2.2} />
              ) : (
                <WifiIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" strokeWidth={2.2} />
              )}
              <p className="text-xs leading-relaxed text-muted-foreground">
                {t("lan.relayedSettingsHint", { host: hostName })}
              </p>
            </div>
            {onNavigateHostSettings && (
              <div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => onNavigateHostSettings(hostId)}
                >
                  {t("lan.jumpToRelayHostSettings", { host: hostName })}
                  <ChevronRightIcon className="size-3.5" />
                </Button>
              </div>
            )}
          </div>
        </Card>
      </Group>
    )
  }

  if (!peer || !bridge?.lan) return null

  const handleToggleRelay = async (allow: boolean) => {
    setBusy(true)
    try {
      await bridge.lan!.updatePeer({ peer_device_id: peer.peer_device_id, allow_relay: allow })
      await refreshLanPeers()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handlePinEndpoint = async (pinned: string | null) => {
    setBusy(true)
    try {
      await bridge.lan!.updatePeer({ peer_device_id: peer.peer_device_id, pinned_endpoint: pinned })
      await refreshLanPeers()
      toast.success(t("lan.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleReconnect = async () => {
    setBusy(true)
    try {
      await bridge.lan!.reconnectPeer(peer.peer_device_id)
      await refreshLanPeers()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRemove = async () => {
    setBusy(true)
    try {
      await bridge.lan!.removePeer(peer.peer_device_id)
      await refreshLanPeers()
      toast.success(t("lan.peerRemoved", { name: peer.name }))
      setConfirmRemove(false)
      onRemoved?.()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Group title={t("lan.badgeDirect")}>
      <Card>
        <Row
          label={t("lan.peerPinnedEndpoint")}
          hint={peer.active_endpoint ? `${t("lan.detailDirectHint")} · ${peer.active_endpoint}` : t("lan.detailDirectHint")}
        >
          <DropdownSelect
            value={peer.pinned_endpoint ?? "__auto__"}
            options={[
              { value: "__auto__", label: t("lan.peerAutoEndpoint") },
              ...peer.endpoints.map((ep) => {
                const key = `${ep.host}:${ep.port}`
                return { value: key, label: key }
              }),
            ]}
            disabled={busy}
            onChange={(val) => void handlePinEndpoint(val === "__auto__" ? null : val)}
            label={t("lan.peerPinnedEndpoint")}
            align="end"
          />
        </Row>
        <Row label={t("lan.peerRelayToggle")} hint={t("lan.peerRelayToggleHint")}>
          <Switch
            checked={peer.allow_relay}
            disabled={busy}
            onCheckedChange={(checked) => void handleToggleRelay(checked)}
          />
        </Row>
        <div className="flex flex-wrap items-center justify-between gap-2 py-3">
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void handleReconnect()}>
            <RefreshCwIcon className={cn("size-3.5", busy && "animate-spin")} />
            {busy ? t("lan.peerReconnecting") : t("lan.peerReconnect")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            className="text-destructive hover:text-destructive"
            onClick={() => setConfirmRemove(true)}
          >
            <Trash2Icon className="size-3.5" />
            {t("lan.peerRemove")}
          </Button>
        </div>
      </Card>

      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t("lan.peerRemoveTitle", { name: peer.name })}
        description={t("lan.peerRemoveDesc")}
        confirmLabel={t("lan.peerRemove")}
        destructive
        pending={busy}
        onConfirm={() => void handleRemove()}
      />
    </Group>
  )
}
