import {
  AAP_METHOD_WATCH_SESSIONS,
  AAP_SESSIONS_SERVICE,
  ListDevicesResponseDeviceRecord,
} from "@aa/core";
import { hilog } from "@kit.PerformanceAnalysisKit";
import { JsonObject, JsonValue, ServerStream } from "meshcall";
import { AppSymbolAssets } from "../components/AppSymbolAssets";
import { AppStore, MergedSessionItem } from "../state/AppStore";
import {
  LocalNotificationCenter,
  SessionAlertKind,
  SessionAlertParams,
} from "./LocalNotifications";

const LOG_DOMAIN: number = 0xAA04;
const LOG_TAG: string = "AASessionAlert";
const RETRY_DELAY_MS: number = 5000;

export function detectSessionAlertTransition(
  previousState: string | undefined,
  nextState: string,
): SessionAlertKind | null {
  if (previousState === undefined || previousState === nextState) {
    return null;
  }
  if (nextState === "waiting" || nextState === "waiting_interaction") {
    return "approval";
  }
  if (nextState === "error") {
    return "error";
  }
  const wasActive: boolean =
    previousState === "running" ||
      previousState === "waiting" ||
      previousState === "waiting_interaction";
  if (wasActive && nextState === "idle") {
    return "activity";
  }
  return null;
}

class ParsedSession {
  public readonly id: string;
  public readonly title: string;
  public readonly status: string;
  public readonly agentId: string;
  public readonly agentTitle: string;

  public constructor(id: string, title: string, status: string, agentId: string, agentTitle: string) {
    this.id = id;
    this.title = title;
    this.status = status;
    this.agentId = agentId;
    this.agentTitle = agentTitle;
  }
}

function parseSession(raw: JsonValue | undefined): ParsedSession | null {
  const obj: JsonObject | undefined = raw === undefined ? undefined : raw.asObject();
  if (obj === undefined) {
    return null;
  }
  const id: string = obj.get("id")?.asString() ?? "";
  if (id.length === 0) {
    return null;
  }
  const ext: JsonObject | undefined = obj.get("ext")?.asObject();
  if (ext !== undefined) {
    if (ext.get("aa/archived")?.asBool() === true || ext.get("aa/hidden")?.asBool() === true) {
      return null;
    }
  }
  const agent: JsonObject | undefined = obj.get("agent")?.asObject();
  return new ParsedSession(
    id,
    obj.get("title")?.asString() ?? "",
    obj.get("status")?.asString() ?? "",
    agent === undefined ? "" : (agent.get("id")?.asString() ?? ""),
    agent === undefined ? "" : (agent.get("title")?.asString() ?? ""),
  );
}

class DeviceSessionWatch {
  public readonly deviceId: string;
  public readonly states: Map<string, string> = new Map<string, string>();
  public stream: ServerStream<JsonValue> | null = null;
  public cancelled: boolean = false;
  public gen: number = 0;

  public constructor(deviceId: string) {
    this.deviceId = deviceId;
  }

  public cancel(): void {
    this.cancelled = true;
    if (this.stream !== null) {
      this.stream.cancel();
      this.stream = null;
    }
  }
}

/**
 * Watches every online device's `aap.v1.Sessions/watch_sessions` stream and posts the same
 * approval / completion / error local alerts iOS and Android derive from session state
 * transitions. Delivery is suppressed while the app is foregrounded, mirroring the
 * `onlyWhenBackground` default shared by both native clients.
 */
export class SessionAlertMonitor {
  private static instance: SessionAlertMonitor | null = null;

  public static getInstance(): SessionAlertMonitor {
    if (SessionAlertMonitor.instance === null) {
      SessionAlertMonitor.instance = new SessionAlertMonitor();
    }
    return SessionAlertMonitor.instance;
  }

  private store: AppStore | null = null;
  private watches: Map<string, DeviceSessionWatch> = new Map<string, DeviceSessionWatch>();
  private enabled: boolean = false;

  public start(store: AppStore): void {
    this.store = store;
    this.enabled = true;
    this.sync();
  }

  public stop(): void {
    this.enabled = false;
    for (const watch of this.watches.values()) {
      watch.cancel();
    }
    this.watches.clear();
  }

  /** Reconciles active session watches with the current online device list. */
  public sync(): void {
    const store: AppStore | null = this.store;
    if (store === null) {
      return;
    }
    if (!this.enabled || !store.isSignedIn || !store.notificationsEnabled || store.tunnels === null) {
      for (const watch of this.watches.values()) {
        watch.cancel();
      }
      this.watches.clear();
      return;
    }
    const desired: Map<string, ListDevicesResponseDeviceRecord> =
      new Map<string, ListDevicesResponseDeviceRecord>();
    for (let i = 0; i < store.devices.length; i++) {
      const device: ListDevicesResponseDeviceRecord = store.devices[i];
      if (device.presence !== "online") {
        continue;
      }
      // Shared devices stay quiet by default, same as iOS/Android "共享与协作通知" off.
      if (device.ownership === "shared") {
        continue;
      }
      // Encrypted devices only stream after pairing; skip until the key is pinned.
      if (device.modeHint === "encrypted" && !store.isDevicePaired(device.id)) {
        continue;
      }
      desired.set(device.id, device);
    }
    for (const existing of Array.from(this.watches.keys())) {
      if (!desired.has(existing)) {
        const watch: DeviceSessionWatch | undefined = this.watches.get(existing);
        if (watch !== undefined) {
          watch.cancel();
        }
        this.watches.delete(existing);
      }
    }
    for (const deviceId of Array.from(desired.keys())) {
      if (!this.watches.has(deviceId)) {
        const watch: DeviceSessionWatch = new DeviceSessionWatch(deviceId);
        this.watches.set(deviceId, watch);
        this.runWatch(watch);
      }
    }
  }

  private async runWatch(watch: DeviceSessionWatch): Promise<void> {
    const store: AppStore | null = this.store;
    if (store === null || store.tunnels === null) {
      return;
    }
    watch.gen += 1;
    const gen: number = watch.gen;
    try {
      const stream: ServerStream<JsonValue> = await store.tunnels.rawServerStream(
        watch.deviceId,
        AAP_SESSIONS_SERVICE,
        AAP_METHOD_WATCH_SESSIONS,
        JsonValue.emptyObject(),
      );
      if (watch.cancelled || watch.gen !== gen) {
        stream.cancel();
        return;
      }
      watch.stream = stream;
      hilog.info(LOG_DOMAIN, LOG_TAG, "watch_sessions open device=%{public}s", watch.deviceId);
      while (!watch.cancelled && watch.gen === gen) {
        const item: JsonValue | null = await stream.next();
        if (item === null) {
          break;
        }
        if (watch.cancelled || watch.gen !== gen) {
          break;
        }
        this.handleFrame(watch, item);
      }
    } catch (err) {
      if (!watch.cancelled) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, "watch_sessions failed device=%{public}s err=%{public}s",
          watch.deviceId, String(err));
      }
    } finally {
      if (watch.stream !== null) {
        watch.stream = null;
      }
    }
    if (!watch.cancelled && this.enabled && this.watches.get(watch.deviceId) === watch) {
      setTimeout(() => {
        if (!watch.cancelled && this.watches.get(watch.deviceId) === watch) {
          this.runWatch(watch);
        }
      }, RETRY_DELAY_MS);
    }
  }

  private handleFrame(watch: DeviceSessionWatch, raw: JsonValue): void {
    const obj: JsonObject | undefined = raw.asObject();
    if (obj === undefined) {
      return;
    }
    const type: string = obj.get("type")?.asString() ?? "";
    if (type === "sessions_snapshot") {
      this.seedSnapshot(watch, obj);
      return;
    }
    if (type === "session_deleted") {
      const sessionId: string = obj.get("session_id")?.asString() ?? "";
      if (sessionId.length > 0) {
        watch.states.delete(sessionId);
      }
      return;
    }
    if (type === "session_upsert") {
      this.handleUpsert(watch, obj.get("session"));
    }
  }

  private seedSnapshot(watch: DeviceSessionWatch, obj: JsonObject): void {
    const sessions: Array<JsonValue> | undefined = obj.get("sessions")?.asArray();
    if (sessions === undefined) {
      return;
    }
    const seen: Set<string> = new Set<string>();
    for (let i = 0; i < sessions.length; i++) {
      const parsed: ParsedSession | null = parseSession(sessions[i]);
      if (parsed === null) {
        continue;
      }
      seen.add(parsed.id);
      watch.states.set(parsed.id, parsed.status);
    }
    for (const existing of Array.from(watch.states.keys())) {
      if (!seen.has(existing)) {
        watch.states.delete(existing);
      }
    }
  }

  private handleUpsert(watch: DeviceSessionWatch, rawSession: JsonValue | undefined): void {
    const session: ParsedSession | null = parseSession(rawSession);
    if (session === null) {
      return;
    }
    const previousState: string | undefined = watch.states.get(session.id);
    watch.states.set(session.id, session.status);
    const kind: SessionAlertKind | null = detectSessionAlertTransition(previousState, session.status);
    if (kind === null) {
      return;
    }
    const store: AppStore | null = this.store;
    if (store === null || !store.notificationsEnabled) {
      return;
    }
    const center: LocalNotificationCenter = LocalNotificationCenter.getInstance();
    if (center.isAppForeground()) {
      return;
    }
    if (store.destination.kind === "chat" &&
      store.destination.deviceId === watch.deviceId &&
      store.destination.sessionId === session.id) {
      return;
    }
    const device: ListDevicesResponseDeviceRecord | undefined =
      store.devices.find((d: ListDevicesResponseDeviceRecord): boolean => d.id === watch.deviceId);
    const merged: MergedSessionItem | undefined = store.sessions.find(
      (s: MergedSessionItem): boolean => s.deviceId === watch.deviceId && s.sessionId === session.id,
    );
    const rawTitle: string = session.title.trim().length > 0
      ? session.title
      : (merged === undefined ? "" : merged.title);
    const agentId: string = session.agentId.trim().length > 0
      ? session.agentId
      : (merged === undefined ? "" : merged.agent);
    const agentName: string = AppSymbolAssets.agentDisplayName(agentId, session.agentTitle);
    const deviceName: string = device === undefined ? watch.deviceId : store.deviceDisplayName(device);
    const encrypted: boolean = device !== undefined && device.modeHint === "encrypted";
    const params: SessionAlertParams = new SessionAlertParams(
      kind,
      watch.deviceId,
      session.id,
      rawTitle,
      agentName,
      deviceName,
      encrypted,
    );
    center.publishSessionAlert(params);
  }
}
