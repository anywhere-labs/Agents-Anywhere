/**
 * `HostRemoteUpdateService`: Cordis v4 service bridging Desktop's local
 * auto-updater with remote `DeviceService` update queries/commands.
 *
 * Automatically clears pending install timers, watchers, and waiters when
 * its Fiber unloads.
 */

import { randomUUID } from "node:crypto";

import { Context, Service, type Disposable } from "cordis";
import { MeshCallError } from "meshcall";

import {
  createUnsupportedRemoteUpdateState,
  type DeviceRemoteUpdateState,
  type LocalAdminHostUpdateAction,
  type LocalAdminHostUpdateCommand,
} from "../../common/remote-update-schemas.js";
import "./host-bus.js";

export interface HostRemoteUpdateServiceConfig {
  readonly connectorVersion: string;
}

export class HostRemoteUpdateService extends Service {
  static readonly name = "hostRemoteUpdate";
  static readonly inject = ["hostBus"] as const;

  private readonly config: HostRemoteUpdateServiceConfig;
  private readonly watchers = new Set<(cmd: LocalAdminHostUpdateCommand) => void>();
  private readonly stateWaiters = new Set<() => void>();
  private state: DeviceRemoteUpdateState | null = null;
  private pendingInstallTimer: NodeJS.Timeout | null = null;

  constructor(ctx: Context, config: HostRemoteUpdateServiceConfig) {
    super(ctx, "hostRemoteUpdate");
    this.config = config;
  }

  [Service.init](): Disposable {
    return () => {
      if (this.pendingInstallTimer) {
        clearTimeout(this.pendingInstallTimer);
        this.pendingInstallTimer = null;
      }
      this.watchers.clear();
      this.state = null;
      for (const wake of [...this.stateWaiters]) wake();
      this.stateWaiters.clear();
    };
  }

  getState(): DeviceRemoteUpdateState {
    if (this.watchers.size === 0 || !this.state) {
      return createUnsupportedRemoteUpdateState(this.config.connectorVersion);
    }
    return { ...this.state };
  }

  reportState(state: DeviceRemoteUpdateState): DeviceRemoteUpdateState {
    const normalized: DeviceRemoteUpdateState = { ...state };
    this.state = normalized;
    this.ctx.hostBus.emit("device:update_changed");
    for (const wake of [...this.stateWaiters]) {
      wake();
    }
    this.stateWaiters.clear();
    return { ...normalized };
  }

  watchCommands(listener: (command: LocalAdminHostUpdateCommand) => void): () => void {
    this.watchers.add(listener);
    return () => {
      this.watchers.delete(listener);
      if (this.watchers.size === 0) {
        this.state = null;
        this.ctx.hostBus.emit("device:update_changed");
      }
    };
  }

  async dispatchCommand(action: LocalAdminHostUpdateAction): Promise<DeviceRemoteUpdateState> {
    const current = this.getState();
    if (this.watchers.size === 0 || !current.supported) {
      throw new MeshCallError(
        "failed_precondition",
        "Remote updates require Agents Anywhere Desktop on this device",
        { retryable: false, details: { reason: "remote_update_unsupported" } },
      );
    }

    const emitCommand = (cmd: LocalAdminHostUpdateCommand) => {
      for (const listener of [...this.watchers]) {
        try {
          listener(cmd);
        } catch {
          // isolate listeners
        }
      }
    };

    if (action === "install") {
      if (!current.can_auto_install) {
        throw new MeshCallError(
          "failed_precondition",
          "Automatic restart-to-update is not supported by this Desktop build",
          { retryable: false, details: { reason: "auto_install_unsupported" } },
        );
      }
      if (current.status !== "ready") {
        throw new MeshCallError(
          "failed_precondition",
          "Update is not downloaded and ready to install yet",
          { retryable: false, details: { reason: "update_not_ready" } },
        );
      }
      const nextState: DeviceRemoteUpdateState = {
        ...current,
        status: "installing",
        error: null,
        error_detail: null,
      };
      this.state = nextState;
      this.ctx.hostBus.emit("device:update_changed");
      const command: LocalAdminHostUpdateCommand = { command_id: randomUUID(), action: "install" };
      if (this.pendingInstallTimer) clearTimeout(this.pendingInstallTimer);
      // Defer emitting the install command briefly so the RPC reply flushes to the remote client
      // before Desktop's beforeQuitAndInstall() tears down the managed Connector tunnel.
      this.pendingInstallTimer = setTimeout(() => {
        this.pendingInstallTimer = null;
        emitCommand(command);
      }, 150);
      this.pendingInstallTimer.unref();
      return { ...nextState };
    }

    const waiter = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.stateWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, 400);
      timer.unref();
      this.stateWaiters.add(finish);
    });

    emitCommand({ command_id: randomUUID(), action });
    await waiter;
    return this.getState();
  }
}

declare module "cordis" {
  interface Context {
    hostRemoteUpdate: HostRemoteUpdateService;
  }
}
