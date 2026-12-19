import type { PushPreferencesView, PutPushPreferencesRequest } from "@/lib/types/v3"
import type { WorkbenchLocalPrefs } from "@/lib/workbench/local-prefs"

export interface NotificationPrefs {
  enabled: boolean
  onApproval: boolean
  onQuestion: boolean
  onComplete: boolean
  onError: boolean
  notifySharedActivity: boolean
  sound: boolean
  questionSound: boolean
  onlyWhenBackground: boolean
  webPushEnabled: boolean
}

export function resolveNotificationPrefs(prefs: Partial<WorkbenchLocalPrefs> | null | undefined): NotificationPrefs {
  return {
    enabled: prefs?.notificationsEnabled !== false,
    onApproval: prefs?.notifyOnApproval !== false,
    onQuestion: prefs?.notifyOnQuestion !== false,
    onComplete: prefs?.notifyOnComplete !== false,
    onError: prefs?.notifyOnError !== false,
    notifySharedActivity: prefs?.notifySharedActivity === true,
    sound: prefs?.notifySound !== false,
    questionSound: prefs?.notifyQuestionSound === true,
    onlyWhenBackground: prefs?.notifyOnlyWhenBackground !== false,
    webPushEnabled: prefs?.webPushEnabled === true,
  }
}

/**
 * Convert a server `GET/PUT /push/preferences` payload into a partial local-prefs patch.
 * Omits any fields absent from older servers so local defaults/overrides are never clobbered.
 */
export function pushPreferencesToLocalPatch(
  remote: Partial<PushPreferencesView> | null | undefined
): Partial<WorkbenchLocalPrefs> {
  if (!remote) return {}
  const patch: Partial<WorkbenchLocalPrefs> = {}
  if (typeof remote.notify_shared_activity === "boolean") {
    patch.notifySharedActivity = remote.notify_shared_activity
  }
  if (typeof remote.notify_on_approval === "boolean") {
    patch.notifyOnApproval = remote.notify_on_approval
  }
  if (typeof remote.notify_on_question === "boolean") {
    patch.notifyOnQuestion = remote.notify_on_question
  }
  if (typeof remote.notify_on_complete === "boolean") {
    patch.notifyOnComplete = remote.notify_on_complete
  }
  if (typeof remote.notify_on_error === "boolean") {
    patch.notifyOnError = remote.notify_on_error
  }
  if (typeof remote.notify_sound === "boolean") {
    patch.notifySound = remote.notify_sound
  }
  return patch
}

/** Build the full 6-field synced payload for `PUT /push/preferences`. */
export function notificationPrefsToPushPayload(prefs: NotificationPrefs): PutPushPreferencesRequest {
  return {
    notify_shared_activity: prefs.notifySharedActivity,
    notify_on_approval: prefs.onApproval,
    notify_on_question: prefs.onQuestion,
    notify_on_complete: prefs.onComplete,
    notify_on_error: prefs.onError,
    notify_sound: prefs.sound,
  }
}
