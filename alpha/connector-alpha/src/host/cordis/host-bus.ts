/**
 * `ConnectorHostBusService`: typed Cordis v4 domain event bus for a single
 * ConnectorHost process.
 *
 * Replaces manual cross-subsystem callback webs (`onSettingsChanged`,
 * `onProjectsChanged`, `subscribeRuntime`, `onAttentionEvent`, etc.). Every
 * listener registered through `ctx.hostBus.on(...)` is owned by the calling
 * plugin's Cordis `Fiber` and unsubscribed automatically when that Fiber
 * unloads.
 */

import { Context, EventEmitter, Service } from "cordis";

import type { PluginAgentExitedEvent } from "../../plugin-host/protocol.js";
import type { PluginHostSnapshot } from "../../plugin-host/supervisor.js";
import type { SessionNotificationEvent } from "../../runtime/agents/multi-agent-aap-hub.js";
import type { SessionSendAcceptedEvent } from "../chat-activity-reporter.js";
import type { RouterTokenEntry } from "../cloud-client.js";

export interface HostSettingsChangedEvent {
  readonly deviceNameChanged?: boolean;
  readonly deviceColorChanged?: boolean;
  readonly telemetryEnabledChanged?: boolean;
  readonly localMcpTokenRotated?: boolean;
  /** True when the change originated from server/remote reconciliation (skip echoing back to cloud). */
  readonly skipCloudAppearanceSync?: boolean;
  /** True when `DeviceService.notifySettingsChanged()` should also be fanned out. */
  readonly notifyDeviceWatchers?: boolean;
}

export interface ConnectorHostBusEvents {
  "settings:changed"(changed: HostSettingsChangedEvent): void;
  "device:settings_changed"(): void;
  "device:paired_clients_changed"(): void;
  "device:projects_changed"(): void;
  "device:update_changed"(): void;
  "device:orches_checked"(): void;
  "projects:changed"(): void;
  "hub:runtime_changed"(): void;
  "session:notification"(event: SessionNotificationEvent): void;
  "session:send_accepted"(event: SessionSendAcceptedEvent): void;
  "attention"(): void;
  "status:changed"(): void;
  "remote:tokens_refreshed"(tokens: RouterTokenEntry[]): void;
  "remote:link_lost"(): void;
  "remote:link_restored"(): void;
  "pluginHost:state_changed"(snapshot: PluginHostSnapshot): void;
  "pluginHost:agent_exited"(event: PluginAgentExitedEvent): void;
}

export interface ConnectorHostBusService
  extends Pick<EventEmitter<ConnectorHostBusEvents>, "on" | "once" | "emit"> {}

export class ConnectorHostBusService extends Service {
  static readonly name = "hostBus";

  private readonly _events: EventEmitter<ConnectorHostBusEvents>;

  static {
    EventEmitter.mixin(this.prototype, "_events", ["on", "once", "emit"]);
  }

  constructor(ctx: Context) {
    super(ctx, "hostBus");
    this._events = new EventEmitter<ConnectorHostBusEvents>(ctx, {
      label: "ctx.hostBus",
    });
  }
}

declare module "cordis" {
  interface Context {
    hostBus: ConnectorHostBusService;
  }
}
