import { common, Want, wantAgent, WantAgent } from "@kit.AbilityKit";
import { BusinessError } from "@kit.BasicServicesKit";
import { hilog } from "@kit.PerformanceAnalysisKit";
import { notificationManager } from "@kit.NotificationKit";

const LOG_DOMAIN: number = 0xAA04;
const LOG_TAG: string = "AANotify";

export type SessionAlertKind = "approval" | "activity" | "error";

const NOTIFICATION_ID_BASE: number = 20000;

const ENCRYPTED_TITLE: string = "Agents Anywhere";
const ENCRYPTED_BODY: string = "加密设备有新动态，请打开应用查看。";

export class SessionAlertTexts {
  public readonly title: string;
  public readonly text: string;

  public constructor(title: string, text: string) {
    this.title = title;
    this.text = text;
  }
}

export class SessionAlertParams {
  public readonly kind: SessionAlertKind;
  public readonly deviceId: string;
  public readonly sessionId: string;
  public readonly sessionTitle: string;
  public readonly agentName: string;
  public readonly deviceName: string;
  public readonly encrypted: boolean;

  public constructor(
    kind: SessionAlertKind,
    deviceId: string,
    sessionId: string,
    sessionTitle: string,
    agentName: string,
    deviceName: string,
    encrypted: boolean,
  ) {
    this.kind = kind;
    this.deviceId = deviceId;
    this.sessionId = sessionId;
    this.sessionTitle = sessionTitle;
    this.agentName = agentName;
    this.deviceName = deviceName;
    this.encrypted = encrypted;
  }
}

function kindLabel(kind: SessionAlertKind): string {
  if (kind === "approval") {
    return "等待审批";
  }
  if (kind === "error") {
    return "运行出错";
  }
  return "回复已完成";
}

/**
 * Builds notification copy 1:1 with iOS `AppModel.evaluateLiveSessionNotification`
 * (`ios-v3/AgentsAnywhere/App/AppModel.swift`): title = 「状态」, body = 「会话标题 · 设备名」
 * (falls back to 「Agent · 设备名」 when the session has no title). Encrypted devices carry
 * only the fixed, content-free strings from `LocalNotificationDispatcher`.
 */
export function buildSessionAlertTexts(params: SessionAlertParams): SessionAlertTexts {
  if (params.encrypted) {
    return new SessionAlertTexts(ENCRYPTED_TITLE, ENCRYPTED_BODY);
  }
  const label: string = kindLabel(params.kind);
  const sessionTitle: string = params.sessionTitle.trim();
  const agentName: string = params.agentName.trim();
  const deviceName: string = params.deviceName.trim();
  const subject: string = sessionTitle.length > 0 ? sessionTitle : agentName;
  const bodyParts: Array<string> = [];
  if (subject.length > 0) {
    bodyParts.push(subject);
  }
  if (deviceName.length > 0) {
    bodyParts.push(deviceName);
  }
  return new SessionAlertTexts(label, bodyParts.join(" · "));
}

export class LocalNotificationCenter {
  private static instance: LocalNotificationCenter | null = null;

  public static getInstance(): LocalNotificationCenter {
    if (LocalNotificationCenter.instance === null) {
      LocalNotificationCenter.instance = new LocalNotificationCenter();
    }
    return LocalNotificationCenter.instance;
  }

  private bundleName: string = "";
  private abilityName: string = "";
  private slotsReady: boolean = false;
  private appForeground: boolean = true;

  public configure(context: common.UIAbilityContext): void {
    try {
      this.bundleName = context.abilityInfo.bundleName;
      this.abilityName = context.abilityInfo.name;
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "configure failed: %{public}s", String(err));
    }
  }

  public setAppForeground(foreground: boolean): void {
    this.appForeground = foreground;
  }

  public isAppForeground(): boolean {
    return this.appForeground;
  }

  public async ensurePermission(context: common.UIAbilityContext): Promise<boolean> {
    try {
      const enabled: boolean = await notificationManager.isNotificationEnabled();
      if (enabled) {
        return true;
      }
      await notificationManager.requestEnableNotification(context);
      return await notificationManager.isNotificationEnabled();
    } catch (err) {
      const error = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, "notification permission failed: %{public}d %{public}s",
        error.code, error.message);
      return false;
    }
  }

  private async ensureSlots(): Promise<void> {
    if (this.slotsReady) {
      return;
    }
    try {
      await notificationManager.addSlot(notificationManager.SlotType.SOCIAL_COMMUNICATION);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "addSlot alerts failed: %{public}s", String(err));
    }
    try {
      await notificationManager.addSlot(notificationManager.SlotType.SERVICE_INFORMATION);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "addSlot activity failed: %{public}s", String(err));
    }
    this.slotsReady = true;
  }

  private async buildWantAgent(params: SessionAlertParams): Promise<WantAgent | undefined> {
    if (this.bundleName.length === 0 || this.abilityName.length === 0) {
      return undefined;
    }
    const wantParams: Record<string, Object> = {
      "aa_device_id": params.deviceId,
      "aa_session_id": params.encrypted ? "" : params.sessionId,
      "aa_event_type": params.kind,
      "aa_encrypted": params.encrypted,
    };
    const want: Want = {
      bundleName: this.bundleName,
      abilityName: this.abilityName,
      parameters: wantParams,
    };
    const info: wantAgent.WantAgentInfo = {
      wants: [want],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 0,
      wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG],
    };
    try {
      return await wantAgent.getWantAgent(info);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "getWantAgent failed: %{public}s", String(err));
      return undefined;
    }
  }

  private static notificationId(sessionKey: string): number {
    let hash: number = 0;
    for (let i = 0; i < sessionKey.length; i++) {
      hash = (hash * 31 + sessionKey.charCodeAt(i)) & 0x7fffffff;
    }
    return NOTIFICATION_ID_BASE + (hash % 20000);
  }

  public async publishSessionAlert(params: SessionAlertParams): Promise<void> {
    const texts: SessionAlertTexts = buildSessionAlertTexts(params);
    try {
      await this.ensureSlots();
      const content: notificationManager.NotificationContent = {
        notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
        normal: {
          title: texts.title,
          text: texts.text,
        },
      };
      const request: notificationManager.NotificationRequest = {
        id: LocalNotificationCenter.notificationId(params.deviceId + "::" + params.sessionId),
        notificationSlotType: params.kind === "activity"
          ? notificationManager.SlotType.SERVICE_INFORMATION
          : notificationManager.SlotType.SOCIAL_COMMUNICATION,
        content: content,
        tapDismissed: true,
        // iOS uses `threadIdentifier = session:<id>` (device:<id> for encrypted devices).
        groupName: params.encrypted || params.sessionId.length === 0
          ? "device:" + params.deviceId
          : "session:" + params.sessionId,
      };
      const agent: WantAgent | undefined = await this.buildWantAgent(params);
      if (agent !== undefined) {
        request.wantAgent = agent;
      }
      await notificationManager.publish(request);
      hilog.info(LOG_DOMAIN, LOG_TAG, "session alert published kind=%{public}s device=%{public}s session=%{public}s",
        params.kind, params.deviceId, params.encrypted ? "(encrypted)" : params.sessionId);
    } catch (err) {
      const error = err as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, "publish failed: %{public}d %{public}s", error.code, error.message);
    }
  }

  public async cancelSessionAlert(deviceId: string, sessionId: string): Promise<void> {
    try {
      await notificationManager.cancel(LocalNotificationCenter.notificationId(deviceId + "::" + sessionId));
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "cancel failed: %{public}s", String(err));
    }
  }
}
