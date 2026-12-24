/**
 * `LocalMcpCoordinatorService`: Cordis v4 service (`"localMcpCoordinator"`)
 * managing Local/Cloud MCP policy flags, token rotation, discovery metadata,
 * and dynamic mounting/disposal of the `LocalMcpService` child Fiber.
 */

import path from "node:path";

import { Context, Service, type Disposable, type Fiber } from "cordis";
import { MeshCallError } from "meshcall";

import type { ChannelIdentity } from "../../common/channel.js";
import { resolveDataDir } from "../../common/paths.js";
import type { LocalAdminLocalMcpConfig } from "../../services/local-admin-service.js";
import "./account-plugin.js";
import "./host-bus.js";
import "./infra-plugin.js";
import { LocalMcpService } from "./local-mcp-plugin.js";

export interface LocalMcpCoordinatorConfig {
  readonly dataDir: string;
  readonly connectorVersion: string;
  readonly channelProfile: ChannelIdentity;
  readonly httpCorsOrigins: string[];
  readonly mcpPort?: number;
  readonly skipLock?: boolean;
  readonly port?: number;
  readonly exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly isStopping: () => boolean;
  readonly getActiveInstanceId: () => string;
  readonly getActiveDeviceName: () => string;
  readonly log: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

export class LocalMcpCoordinatorService extends Service {
  static readonly name = "localMcpCoordinator";
  static readonly inject = ["storage", "hostBus", "account", "terminals", "hub"] as const;

  private readonly config: LocalMcpCoordinatorConfig;
  private mcpFiber: Fiber<LocalMcpService> | null = null;
  private mcpService: LocalMcpService | null = null;

  constructor(ctx: Context, config: LocalMcpCoordinatorConfig) {
    super(ctx, "localMcpCoordinator");
    this.config = config;
  }

  [Service.init](): Disposable<Promise<void>> {
    return async () => {
      const fiber = this.mcpFiber;
      this.mcpFiber = null;
      this.mcpService = null;
      await fiber?.dispose().catch(() => undefined);
    };
  }

  get url(): string | null {
    return this.mcpService?.url ?? null;
  }

  get isRunning(): boolean {
    return this.mcpService?.isRunning ?? false;
  }

  effectiveAllowLocalMcp(): boolean {
    return this.ctx.storage.stateDb.getEffectiveAllowLocalMcp(
      this.ctx.account.activeProfile()?.binding ?? null,
    );
  }

  effectiveAllowCloudMcp(): boolean {
    return this.ctx.storage.stateDb.getEffectiveAllowCloudMcp(
      this.ctx.account.activeProfile()?.binding ?? null,
    );
  }

  effectiveAllowMcp(): boolean {
    return this.ctx.storage.stateDb.getEffectiveAllowMcp(
      this.ctx.account.activeProfile()?.binding ?? null,
    );
  }

  private resolveLocalMcpPort(): number {
    if (this.config.mcpPort !== undefined) return this.config.mcpPort;
    if (this.config.skipLock || this.config.port !== undefined) return 0;
    const rawEnv = process.env.AA_LOCAL_MCP_PORT?.trim();
    if (rawEnv) {
      const parsed = Number.parseInt(rawEnv, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) return parsed;
    }
    return this.config.channelProfile.defaultLocalMcpPort;
  }

  async syncServer(): Promise<void> {
    const shouldRun = !this.config.isStopping() && this.effectiveAllowLocalMcp();
    if (shouldRun) {
      if (!this.mcpFiber) {
        const fiber = this.ctx.use(LocalMcpService, {
          serverOptions: {
            dataDir: this.config.dataDir,
            connectorVersion: this.config.connectorVersion,
            stateDb: this.ctx.storage.stateDb,
            hub: this.ctx.hub.hub,
            terminals: this.ctx.terminals.manager,
            getDeviceId: () => this.config.getActiveInstanceId(),
            getDeviceName: () => this.config.getActiveDeviceName(),
            getMode: () => this.ctx.account.activeProfile()?.binding?.mode ?? null,
            isMcpAllowed: () => this.effectiveAllowLocalMcp(),
            getToken: () => this.ctx.storage.stateDb.getOrCreateLocalMcpToken(),
            httpCorsOrigins: this.config.httpCorsOrigins,
            preferredPort: this.resolveLocalMcpPort(),
            onLog: this.config.log,
          },
        });
        this.mcpFiber = fiber;
        try {
          this.mcpService = await fiber;
        } catch (err) {
          if (this.mcpFiber === fiber) {
            this.mcpFiber = null;
            this.mcpService = null;
          }
          await fiber.dispose().catch(() => undefined);
          throw err;
        }
      }
    } else if (this.mcpFiber) {
      const fiber = this.mcpFiber;
      this.mcpFiber = null;
      this.mcpService = null;
      await fiber.dispose().catch(() => undefined);
    }
  }

  private buildConfig(): LocalAdminLocalMcpConfig {
    const allowLocalMcp = this.effectiveAllowLocalMcp();
    const mode = this.ctx.account.activeProfile()?.binding?.mode ?? null;
    const releaseDefaultDir = resolveDataDir(undefined, {}, { channel: "release" });
    const extraDirArgs =
      path.resolve(this.config.dataDir) !== path.resolve(releaseDefaultDir)
        ? ["--data-dir", this.config.dataDir]
        : [];
    const argvEntry = process.argv[1] ? path.resolve(process.argv[1]) : "";
    const hasScriptEntry = /\.(?:[cm]?js)$/i.test(argvEntry);
    const stdioCommand = hasScriptEntry
      ? process.execPath
      : this.config.channelProfile.cliCommandNames[1];
    const stdioArgs = hasScriptEntry
      ? [argvEntry, "mcp", "serve", ...extraDirArgs]
      : ["mcp", "serve", ...extraDirArgs];
    const stdioEnv: Record<string, string> =
      hasScriptEntry && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {};

    return {
      allow_mcp: allowLocalMcp,
      mode,
      url: allowLocalMcp ? (this.mcpService?.url ?? null) : null,
      token: allowLocalMcp ? this.ctx.storage.stateDb.getOrCreateLocalMcpToken() : null,
      data_dir: this.config.dataDir,
      stdio_command: stdioCommand,
      stdio_args: stdioArgs,
      stdio_env: stdioEnv,
    };
  }

  async setMcp(allow: boolean): Promise<boolean> {
    const binding = this.ctx.account.activeProfile()?.binding ?? null;
    const res = await this.setMcpPolicy({
      allowLocalMcp: allow,
      ...(binding?.mode === "normal" ? { allowCloudMcp: allow } : {}),
    });
    return res.allowMcp;
  }

  async setMcpPolicy(input: {
    allowLocalMcp?: boolean;
    allowCloudMcp?: boolean;
  }): Promise<{ allowMcp: boolean; allowLocalMcp: boolean; allowCloudMcp: boolean }> {
    return this.config.exclusive(async () => {
      const stateDb = this.ctx.storage.stateDb;
      const profile = this.ctx.account.activeProfile();
      const binding = profile?.binding ?? null;
      if (input.allowCloudMcp === true) {
        if (!binding) {
          throw new MeshCallError("failed_precondition", "Enable remote access before allowing Cloud MCP", {
            retryable: false,
            details: { reason: "not_enrolled" },
          });
        }
        if (binding.mode === "encrypted") {
          throw new MeshCallError("failed_precondition", "Cloud MCP is disabled in end-to-end encrypted mode", {
            retryable: false,
            details: { reason: "cloud_mcp_forbidden_in_encrypted_mode" },
          });
        }
      }

      const nextLocal =
        input.allowLocalMcp !== undefined
          ? input.allowLocalMcp
          : stateDb.getEffectiveAllowLocalMcp(binding);
      const nextCloud =
        binding?.mode === "normal"
          ? input.allowCloudMcp !== undefined
            ? input.allowCloudMcp
            : stateDb.getEffectiveAllowCloudMcp(binding)
          : false;

      if (profile && binding) {
        stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
          ...binding,
          allowMcp: nextLocal || nextCloud,
          allowLocalMcp: nextLocal,
          allowCloudMcp: nextCloud,
        });
      }
      if (input.allowLocalMcp !== undefined) {
        stateDb.updateSettings({ allowLocalMcp: nextLocal, allowMcp: nextLocal });
      }
      await this.syncServer();
      this.ctx.hostBus.emit("device:settings_changed");
      this.ctx.hostBus.emit("status:changed");
      return {
        allowMcp: this.effectiveAllowMcp(),
        allowLocalMcp: this.effectiveAllowLocalMcp(),
        allowCloudMcp: this.effectiveAllowCloudMcp(),
      };
    });
  }

  async getLocalMcpConfig(): Promise<LocalAdminLocalMcpConfig> {
    return this.config.exclusive(async () => {
      if (this.effectiveAllowLocalMcp() && !this.mcpService?.isRunning) {
        await this.syncServer();
      }
      return this.buildConfig();
    });
  }

  async rotateLocalMcpToken(): Promise<LocalAdminLocalMcpConfig> {
    return this.config.exclusive(async () => {
      this.ctx.storage.stateDb.rotateLocalMcpToken();
      if (this.effectiveAllowLocalMcp()) {
        await this.syncServer();
        this.ctx.hostBus.emit("settings:changed", {
          localMcpTokenRotated: true,
          skipCloudAppearanceSync: true,
        });
      }
      return this.buildConfig();
    });
  }
}

declare module "cordis" {
  interface Context {
    localMcpCoordinator: LocalMcpCoordinatorService;
  }
}
