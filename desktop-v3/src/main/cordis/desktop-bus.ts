/**
 * `DesktopBusService` (`"desktopBus"`): typed in-process Cordis v4 event bus for Desktop main process.
 *
 * Isolates listener exceptions so one subscriber error never blocks sibling plugins
 * (tray, menu, IPC broadcast, notifications, remote update sync).
 */

import { Context, EventEmitter, Service } from "cordis";

import type {
  DesktopConflictInfo,
  DesktopLocalConnection,
  DesktopSettings,
  DesktopStateSnapshot,
  DesktopUpdateState,
  DesktopKeychainNoticeState,
  LocalAdminPairing,
  LocalAdminPairingEvent,
} from "../../shared/bridge.js";
import type { LocalAdminHostUpdateCommand } from "../../../generated/local-admin.js";

export interface SettingsChangedEvent {
  readonly prev: DesktopSettings;
  readonly next: DesktopSettings;
  readonly patch: Partial<DesktopSettings>;
}

export interface DesktopBusEvents {
  "connector:state"(state: DesktopStateSnapshot): void;
  "connector:local_connection"(conn: DesktopLocalConnection | null): void;
  "connector:pairing_event"(event: LocalAdminPairingEvent): void;
  "connector:pairing_approval_needed"(pairing: LocalAdminPairing): void;
  "connector:pairing_lockout"(event: Extract<LocalAdminPairingEvent, { type: "lockout" }>): void;
  "connector:conflict"(conflict: DesktopConflictInfo): void;
  "connector:host_update_command"(command: LocalAdminHostUpdateCommand): void;
  "connector:quit_requested"(): void;
  "settings:changed"(event: SettingsChangedEvent): void;
  "update:state"(state: DesktopUpdateState): void;
  "theme:changed"(): void;
  "window:focus"(focused: boolean): void;
  "keychain-notice:state"(state: DesktopKeychainNoticeState): void;
  "system:resume"(): void;
}

export type DesktopBusEventName = keyof DesktopBusEvents;

export class DesktopBusService extends Service {
  static override readonly name = "desktopBus";

  private readonly _events: EventEmitter<DesktopBusEvents>;

  constructor(ctx: Context) {
    super(ctx, "desktopBus");
    this._events = new EventEmitter<DesktopBusEvents>(ctx, { label: "ctx.desktopBus" });
  }

  on<K extends DesktopBusEventName>(
    event: K,
    listener: DesktopBusEvents[K],
    options?: { prepend?: boolean },
  ): () => void {
    return this._events.on(event, listener, options);
  }

  once<K extends DesktopBusEventName>(
    event: K,
    listener: DesktopBusEvents[K],
    options?: { prepend?: boolean },
  ): () => void {
    return this._events.once(event, listener, options);
  }

  emit<K extends DesktopBusEventName>(
    event: K,
    ...args: Parameters<DesktopBusEvents[K]>
  ): void {
    try {
      this._events.emit(event, ...args);
    } catch (err) {
      console.error(`[desktop-v3] desktopBus listener error on "${String(event)}":`, err);
    }
  }
}

declare module "cordis" {
  interface Context {
    desktopBus: DesktopBusService;
  }
}
