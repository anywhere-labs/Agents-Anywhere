import type { WorkbenchLocalPrefs } from "@/lib/workbench/local-prefs"

export interface NotificationPrefs {
  enabled: boolean
  onApproval: boolean
  onComplete: boolean
  onError: boolean
  notifySharedActivity: boolean
  sound: boolean
  onlyWhenBackground: boolean
  webPushEnabled: boolean
}

export function resolveNotificationPrefs(prefs: Partial<WorkbenchLocalPrefs> | null | undefined): NotificationPrefs {
  return {
    enabled: prefs?.notificationsEnabled !== false,
    onApproval: prefs?.notifyOnApproval !== false,
    onComplete: prefs?.notifyOnComplete !== false,
    onError: prefs?.notifyOnError !== false,
    notifySharedActivity: prefs?.notifySharedActivity === true,
    sound: prefs?.notifySound !== false,
    onlyWhenBackground: prefs?.notifyOnlyWhenBackground !== false,
    webPushEnabled: prefs?.webPushEnabled === true,
  }
}
