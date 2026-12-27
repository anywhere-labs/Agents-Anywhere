/**
 * Shared pure semantic styling, status formatting, and error translation helpers for `aa.chat.v1` UI.
 *
 * Strictly uses Anywhere UI v2 semantic tokens (`bg-success`, `bg-warning`, `bg-destructive`,
 * `bg-muted-foreground`, etc.) — zero hardcoded hex colors or raw Tailwind palette classes.
 */

import {
  ERR_DEVICE_E2EE_UNSUPPORTED,
  ERR_DEVICE_OFFLINE,
  ERR_DEVICE_PERMISSION_REQUIRED,
  ERR_HANDLE_TAKEN,
  ERR_INTERACTION_CLOSED,
  ERR_INTERACTION_NOT_INLINE,
  ERR_INTERRUPT_HUMAN_ONLY,
  ERR_INVITE_INVALID,
  ERR_ROOM_PAUSED,
  ERR_SESSION_ALREADY_IN_ROOM,
  type BusyDeliveryPolicy,
  type Delivery,
  type DeliveryStatus,
  type Participant,
  type ParticipantActivity,
} from "@/lib/chat/chat-types"
import { extractChatErrorCode } from "@/lib/chat/chat-client"
import type { MessageKey, Vars } from "@/lib/i18n"

type TranslateFn = (key: MessageKey, vars?: Vars) => string

export function groupHref(roomId: string): string {
  return `/groups/${encodeURIComponent(roomId)}`
}

export function activityDotClass(activity: ParticipantActivity): string {
  switch (activity) {
    case "running":
      return "bg-success"
    case "waiting":
      return "bg-warning"
    case "error":
      return "bg-destructive"
    case "paused_e2ee":
      return "bg-warning/70"
    case "offline":
      return "bg-muted-foreground/40"
    case "idle":
    default:
      return "bg-muted-foreground/65"
  }
}

export function activityLabel(activity: ParticipantActivity, t: TranslateFn): string {
  switch (activity) {
    case "running":
      return t("groups.activityRunning")
    case "waiting":
      return t("groups.activityWaiting")
    case "offline":
      return t("groups.activityOffline")
    case "paused_e2ee":
      return t("groups.activityPausedE2ee")
    case "error":
      return t("groups.activityError")
    case "idle":
    default:
      return t("groups.activityIdle")
  }
}

export function busyPolicyLabel(policy: BusyDeliveryPolicy, t: TranslateFn): string {
  switch (policy) {
    case "defer":
      return t("groups.policyDefer")
    case "interrupt":
      return t("groups.policyInterrupt")
    case "queue":
    default:
      return t("groups.policyQueue")
  }
}

export function deliveryStatusLabel(status: DeliveryStatus, t: TranslateFn): string {
  switch (status) {
    case "pending":
      return t("groups.deliveryPending")
    case "steered":
      return t("groups.deliverySteered")
    case "delivered":
      return t("groups.deliveryDelivered")
    case "queued":
      return t("groups.deliveryQueued")
    case "deferred":
      return t("groups.deliveryDeferred")
    case "waiting_approval":
      return t("groups.deliveryWaitingApproval")
    case "replied":
      return t("groups.deliveryReplied")
    case "offline_queued":
      return t("groups.deliveryOfflineQueued")
    case "expired":
      return t("groups.deliveryExpired")
    case "paused_e2ee":
      return t("groups.deliveryPausedE2ee")
    case "cancelled":
      return t("groups.deliveryCancelled")
    case "failed":
      return t("groups.deliveryFailed")
  }
}

export function isDeliveryRetryable(status: DeliveryStatus): boolean {
  return (
    status === "failed" ||
    status === "offline_queued" ||
    status === "deferred" ||
    status === "expired"
  )
}

export function isDeliveryCancellable(status: DeliveryStatus): boolean {
  return status === "pending" || status === "offline_queued" || status === "deferred"
}

export function isDeliveryDeliveredOrDone(status: DeliveryStatus): boolean {
  return (
    status === "delivered" ||
    status === "steered" ||
    status === "replied" ||
    status === "queued" ||
    status === "waiting_approval"
  )
}

export function summarizeDeliveries(
  deliveries: readonly Delivery[],
  participantById: ReadonlyMap<string, Participant>,
  t: TranslateFn
): string | null {
  if (deliveries.length === 0) return null
  if (deliveries.length === 1) {
    const d = deliveries[0]!
    const target = participantById.get(d.target_participant_id)
    const targetName = target?.display_name || target?.handle || d.target_participant_id
    return t("groups.deliverySingle", {
      status: deliveryStatusLabel(d.status, t),
      target: targetName,
    })
  }
  const doneCount = deliveries.filter((d) => isDeliveryDeliveredOrDone(d.status)).length
  const failedCount = deliveries.filter(
    (d) => d.status === "failed" || d.status === "expired" || d.status === "paused_e2ee"
  ).length
  const waitingCount = deliveries.filter((d) => d.status === "waiting_approval").length
  if (waitingCount > 0) {
    return `${t("groups.deliveryAggregate", { done: doneCount, total: deliveries.length })} · ${t("groups.deliveryWaitingApproval")}`
  }
  if (failedCount > 0) {
    return `${t("groups.deliveryAggregate", { done: doneCount, total: deliveries.length })} · ${t("groups.deliveryFailed")}`
  }
  return t("groups.deliveryAggregate", { done: doneCount, total: deliveries.length })
}

export function formatChatError(err: unknown, t: TranslateFn): string {
  const code = extractChatErrorCode(err)
  switch (code) {
    case ERR_DEVICE_E2EE_UNSUPPORTED:
      return t("groups.errorE2ee")
    case ERR_SESSION_ALREADY_IN_ROOM:
      return t("groups.errorAlreadyInRoom")
    case ERR_DEVICE_PERMISSION_REQUIRED:
      return t("groups.errorDevicePermission")
    case ERR_DEVICE_OFFLINE:
      return t("groups.errorDeviceOffline")
    case ERR_INTERRUPT_HUMAN_ONLY:
      return t("groups.errorInterruptHumanOnly")
    case ERR_INTERACTION_NOT_INLINE:
      return t("groups.errorInteractionNotInline")
    case ERR_INTERACTION_CLOSED:
      return t("groups.errorInteractionClosed")
    case ERR_HANDLE_TAKEN:
      return t("groups.errorHandleTaken")
    case ERR_ROOM_PAUSED:
      return t("groups.errorRoomPaused")
    case ERR_INVITE_INVALID:
      return t("groups.acceptInvalidToken")
    default:
      return err instanceof Error && err.message ? err.message : t("groups.errorGeneric")
  }
}
