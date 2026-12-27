/**
 * `RemoteConnectionService`: Cordis v4 service (`"remoteConnection"`) owning
 * cloud enrollment, online/offline/mode transitions, exponential-backoff remote
 * reconnection, token caching, remote force-logout, server appearance
 * reconciliation, drive progress reporting, and the `RemoteMeshService` child Fiber.
 */

import { randomUUID } from "node:crypto";

import { Context, Service, type Disposable, type Fiber } from "cordis";
import {
  generateE2EKey,
  InvalidArgumentError,
  MeshCallError,
  type Mesh,
} from "meshcall";

import { isPlaceholderDeviceName, resolveOnlineDeviceName } from "../../common/device-name.js";
import type { DeviceMode } from "../../contracts/timeline-types.js";
import { devicePlatform } from "../../runtime/device/device-ops.js";
import { classifyRuntimeErrorCode } from "../../runtime/telemetry/telemetry-reporter.js";
import type { LocalAdminStatus } from "../../services/local-admin-service.js";
import type { ProfileRecord } from "../../storage/state-db.js";
import {
  CloudHttpError,
  isDeviceIdConflict,
  type CloudClient,
  type CloudDeviceRecord,
  type RouterTokenEntry,
} from "../cloud-client.js";
import { classifyCloudError } from "./account-plugin.js";
import "./host-bus.js";
import "./host-lifecycle.js";
import "./infra-plugin.js";
import "./local-mcp-coordinator-plugin.js";
import "./local-mesh-plugin.js";
import {
  ChatActivityReporterPlugin,
  RemoteMeshService,
} from "./remote-mesh-plugin.js";
import "./rpc-services-plugin.js";
import "./telemetry-plugin.js";

const REMOTE_RETRY_INITIAL_MS = 2_000;
const REMOTE_RETRY_MAX_MS = 60_000;

export type RemoteConnectionState = LocalAdminStatus["connection"];

export function isRevokedDeviceCredentialsError(err: unknown): boolean {
  return err instanceof CloudHttpError && err.status === 401;
}

export interface RemoteConnectionConfig {
  readonly connectorVersion: string;
  readonly optionDeviceName?: string;
  readonly cloud: CloudClient;
  readonly buildRemoteMesh?: (
    entry: RouterTokenEntry,
    credentials: { token: () => Promise<string> },
  ) => Mesh;
}

export class RemoteConnectionService extends Service {
  static readonly name = "remoteConnection";
  static readonly inject = [
    "storage",
    "security",
    "rpcServices",
    "hostBus",
    "hostLifecycle",
    "account",
    "localMesh",
    "localMcpCoordinator",
  ] as const;

  private readonly config: RemoteConnectionConfig;
  private remoteFiber: Fiber<RemoteMeshService> | null = null;
  private remoteService: RemoteMeshService | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private retryDelay = REMOTE_RETRY_INITIAL_MS;
  private remoteGeneration = 0;
  private routerToken: { token: string; expiresAtMs: number } | null = null;
  private connectionState: RemoteConnectionState = "offline";
  private lastErrorText: string | null = null;
  private readonly driveProgressInFlight = new Set<string>();

  constructor(ctx: Context, config: RemoteConnectionConfig) {
    super(ctx, "remoteConnection");
    this.config = config;
  }

  [Service.init](): Disposable<Promise<void>> {
    this.ctx.use(ChatActivityReporterPlugin, {
      onPermissionDeniedRefresh: (failedToken) =>
        this.refreshForPermissionDenied(failedToken),
      log: (level, message) => {
        if (level === "debug") this.ctx.storage.logStore.log("debug", "chat", message);
        else this.ctx.hostLifecycle.log(level, message);
      },
    });
    return async () => {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      await this.disconnectInternal().catch(() => undefined);
    };
  }

  get connection(): RemoteConnectionState {
    return this.connectionState;
  }

  get lastError(): string | null {
    return this.lastErrorText;
  }

  get isConnected(): boolean {
    return this.remoteService?.isRouterConnected ?? false;
  }

  get generation(): number {
    return this.remoteGeneration;
  }

  setConnection(connection: RemoteConnectionState, error: string | null = null): void {
    this.connectionState = connection;
    this.lastErrorText = error;
    this.ctx.hostBus.emit("status:changed");
  }

  clearRouterToken(): void {
    this.routerToken = null;
  }

  /**
   * 1-shot forced Router Token refresh & reconnect when a newly deployed server scope
   * (e.g. `aa.chat.v1.Chat`) rejects an older cached device Router Token with `PermissionDeniedError`.
   */
  async refreshForPermissionDenied(failedToken: string): Promise<boolean> {
    return this.ctx.hostLifecycle.exclusive(async () => {
      if (this.ctx.hostLifecycle.isStopping) return false;
      const profile = this.ctx.account.activeProfile();
      const binding = profile?.binding;
      if (!profile?.auth || !binding?.enrollOnline || !this.remoteService) return false;
      if (failedToken && this.routerToken && this.routerToken.token !== failedToken) {
        // Another path already rotated the router token.
        return true;
      }
      this.routerToken = null;
      try {
        await this.connectInternal(true);
        return this.isConnected;
      } catch {
        return false;
      }
    });
  }

  reportDriveUploadProgress(event: {
    fileId: string;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond: number | null;
  }): void {
    const profile = this.ctx.account.activeProfile();
    const binding = profile?.binding;
    if (!profile || !binding?.deviceSecret) return;
    if (this.driveProgressInFlight.has(event.fileId)) return;
    this.driveProgressInFlight.add(event.fileId);
    void this.config.cloud
      .reportDriveUploadProgress(profile.serverUrl, {
        deviceId: binding.deviceId,
        deviceSecret: binding.deviceSecret,
        fileId: event.fileId,
        phase: "uploading",
        transferredBytes: event.transferredBytes,
        totalBytes: event.totalBytes,
        bytesPerSecond: event.bytesPerSecond,
      })
      .catch((err) => {
        this.ctx.storage.logStore.log(
          "debug",
          "drive",
          `progress report skipped for ${event.fileId}: ${String(err)}`,
        );
      })
      .finally(() => {
        this.driveProgressInFlight.delete(event.fileId);
      });
  }

  private async registerAndBindDevice(
    profile: ProfileRecord,
    accessToken: string,
    mode: DeviceMode,
    settingsDeviceName: string | null,
    fallbackBindingName?: string,
  ): Promise<void> {
    const stateDb = this.ctx.storage.stateDb;
    const keys = await generateE2EKey();
    const platform = devicePlatform();
    const settingsColor = stateDb.getSettings().deviceColor;
    const deviceName = resolveOnlineDeviceName({
      localDeviceName: settingsDeviceName,
      optionDeviceName: this.config.optionDeviceName,
      bindingDeviceName: fallbackBindingName,
    });
    let registered: Awaited<ReturnType<CloudClient["registerDevice"]>> | null = null;
    let deviceId = randomUUID();
    for (let attempt = 0; attempt < 3 && !registered; attempt += 1) {
      try {
        registered = await this.config.cloud.registerDevice(profile.serverUrl, accessToken, {
          deviceId,
          name: deviceName,
          ...(settingsColor ? { color: settingsColor } : {}),
          platform,
          modeHint: mode,
          connectorVersion: this.config.connectorVersion,
          ...(mode === "encrypted" ? { e2ePublicKeyHint: keys.publicKey } : {}),
        });
      } catch (error) {
        if (isDeviceIdConflict(error) && attempt < 2) {
          deviceId = randomUUID();
          continue;
        }
        throw error;
      }
    }
    if (!registered) {
      throw new MeshCallError("internal", "Device registration failed", { retryable: true });
    }
    if (settingsDeviceName !== null && isPlaceholderDeviceName(settingsDeviceName)) {
      stateDb.updateSettings({ deviceName: null }, { markCloudSync: false });
    }
    const initialAllow = mode === "normal" ? stateDb.getSettings().allowLocalMcp : false;
    stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
      enrollOnline: true,
      mode,
      deviceId,
      deviceSecret: registered.device_secret,
      e2ePublicKey: keys.publicKey,
      e2ePrivateKey: keys.privateKey,
      allowMcp: initialAllow,
      allowLocalMcp: initialAllow,
      allowCloudMcp: initialAllow,
      deviceName,
    });
    stateDb.clearPendingCloudAppearanceSync();
    this.routerToken = null;
    await this.ctx.hostLifecycle.syncLocalInstance();
    await this.ctx.localMcpCoordinator.syncServer();
    this.ctx.hostBus.emit("device:settings_changed");
  }

  reconcileServerAppearance(server: {
    name?: string | null;
    color?: string | null;
    hasColor?: boolean;
  }): boolean {
    const stateDb = this.ctx.storage.stateDb;
    const pending = stateDb.getPendingCloudAppearanceSync();
    const profile = this.ctx.account.activeProfile();
    const binding = profile?.binding ?? null;
    let changed = false;

    if (!pending.name && typeof server.name === "string") {
      const trimmed = server.name.trim();
      if (
        trimmed.length > 0 &&
        !isPlaceholderDeviceName(trimmed) &&
        (this.ctx.hostLifecycle.activeDeviceName() !== trimmed ||
          (binding !== null && binding.deviceName !== trimmed))
      ) {
        stateDb.updateSettings({ deviceName: trimmed }, { markCloudSync: false });
        if (profile && binding && binding.deviceName !== trimmed) {
          stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
            ...binding,
            deviceName: trimmed,
          });
        }
        changed = true;
      }
    }

    if (!pending.color && server.hasColor) {
      const nextColor =
        typeof server.color === "string" && server.color.trim().length > 0
          ? server.color.trim().toLowerCase()
          : null;
      if (stateDb.getSettings().deviceColor !== nextColor) {
        stateDb.updateSettings({ deviceColor: nextColor }, { markCloudSync: false });
        changed = true;
      }
    }

    if (changed) {
      this.ctx.hostBus.emit("settings:changed", {
        deviceNameChanged: true,
        deviceColorChanged: true,
        skipCloudAppearanceSync: true,
      });
      this.ctx.hostBus.emit("device:settings_changed");
      this.ctx.hostBus.emit("status:changed");
    }
    return changed;
  }

  async goOnline(input: { mode?: DeviceMode }): Promise<void> {
    await this.ctx.hostLifecycle.exclusive(async () => {
      const stateDb = this.ctx.storage.stateDb;
      try {
        let profile = this.ctx.account.requireProfile();
        if (!profile.auth) {
          throw new MeshCallError("unauthenticated", "Not logged in", {
            retryable: false,
            details: { reason: "not_logged_in" },
          });
        }
        profile = await this.ctx.account.freshAuth(profile);
        const auth = profile.auth!;
        const settingsDeviceName = stateDb.getSettings().deviceName;
        if (!profile.binding) {
          if (!input.mode) {
            throw new InvalidArgumentError(
              "mode (encrypted | normal) must be chosen on first enrollment",
              { details: { reason: "mode_required" } },
            );
          }
          await this.registerAndBindDevice(profile, auth.accessToken, input.mode, settingsDeviceName);
          await this.connectInternal(true);
          return;
        }

        const existingBinding = profile.binding;
        if (settingsDeviceName !== null && isPlaceholderDeviceName(settingsDeviceName)) {
          stateDb.updateSettings({ deviceName: null }, { markCloudSync: false });
        }
        const pendingAppearance = stateDb.getPendingCloudAppearanceSync();
        const optionName = this.config.optionDeviceName?.trim() || null;
        const hasExplicitOptionRename = Boolean(
          optionName &&
            !isPlaceholderDeviceName(optionName) &&
            optionName !== existingBinding.deviceName,
        );
        const shouldPushName =
          pendingAppearance.name ||
          hasExplicitOptionRename ||
          isPlaceholderDeviceName(existingBinding.deviceName);
        const shouldPushColor = pendingAppearance.color;
        const deviceName = resolveOnlineDeviceName({
          localDeviceName: stateDb.getSettings().deviceName,
          optionDeviceName: this.config.optionDeviceName,
          bindingDeviceName: existingBinding.deviceName,
        });

        let bindingMissingOnServer = false;
        let serverDevice: CloudDeviceRecord | undefined;
        const settingsColor = stateDb.getSettings().deviceColor;
        try {
          serverDevice = await this.config.cloud.updateDevice(
            profile.serverUrl,
            auth.accessToken,
            existingBinding.deviceId,
            {
              connectorVersion: this.config.connectorVersion,
              modeHint: existingBinding.mode,
              ...(existingBinding.mode === "encrypted"
                ? { e2ePublicKeyHint: existingBinding.e2ePublicKey }
                : {}),
              ...(shouldPushName ? { name: deviceName } : {}),
              ...(shouldPushColor
                ? settingsColor
                  ? { color: settingsColor }
                  : { clearColor: true }
                : {}),
            },
          );
          if (shouldPushName || shouldPushColor) {
            stateDb.clearPendingCloudAppearanceSync({
              ...(shouldPushName ? { name: true } : {}),
              ...(shouldPushColor ? { color: true } : {}),
            });
          }
        } catch (error) {
          if (error instanceof CloudHttpError && error.status === 404) {
            bindingMissingOnServer = true;
          } else {
            this.ctx.hostLifecycle.log("warn", `device name sync failed: ${String(error)}`);
          }
        }

        if (bindingMissingOnServer) {
          this.ctx.hostLifecycle.log(
            "warn",
            "stored device record no longer exists on server; re-registering device",
          );
          stateDb.clearProfileBinding(profile.profileId);
          await this.registerAndBindDevice(
            profile,
            auth.accessToken,
            input.mode ?? existingBinding.mode,
            stateDb.getSettings().deviceName,
            existingBinding.deviceName,
          );
          await this.connectInternal(true);
          return;
        }

        stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
          ...existingBinding,
          deviceName: shouldPushName ? deviceName : existingBinding.deviceName,
          enrollOnline: true,
        });
        if (serverDevice) {
          this.reconcileServerAppearance({
            name: serverDevice.name,
            color: serverDevice.color,
            hasColor: Object.prototype.hasOwnProperty.call(serverDevice, "color"),
          });
        }
        await this.ctx.localMcpCoordinator.syncServer();
        try {
          await this.connectInternal(true);
        } catch (error) {
          if (isRevokedDeviceCredentialsError(error)) {
            this.ctx.hostLifecycle.log(
              "warn",
              "stored device credentials were revoked on server; re-registering device",
            );
            stateDb.clearProfileBinding(profile.profileId);
            await this.registerAndBindDevice(
              profile,
              auth.accessToken,
              input.mode ?? existingBinding.mode,
              settingsDeviceName,
              existingBinding.deviceName,
            );
            await this.connectInternal(true);
          } else {
            throw error;
          }
        }
      } catch (err) {
        throw classifyCloudError(err);
      }
    });
  }

  async goOffline(): Promise<void> {
    await this.ctx.hostLifecycle.exclusive(async () => {
      const profile = this.ctx.account.requireProfile();
      await this.disconnectInternal();
      if (profile.binding) {
        this.ctx.storage.stateDb.upsertProfileBinding(
          profile.profileId,
          profile.serverUrl,
          profile.userId,
          {
            ...profile.binding,
            enrollOnline: false,
          },
        );
      }
      this.setConnection("offline");
    });
  }

  async switchMode(mode: DeviceMode): Promise<void> {
    await this.ctx.hostLifecycle.exclusive(async () => {
      const stateDb = this.ctx.storage.stateDb;
      const profile = this.ctx.account.requireProfile();
      const binding = profile.binding;
      if (!binding) {
        throw new MeshCallError("failed_precondition", "Device is not enrolled", {
          retryable: false,
          details: { reason: "not_enrolled" },
        });
      }
      if (binding.mode === mode) return;
      const wasConnected = this.isConnected;
      await this.disconnectInternal();
      const nextAllow = mode === "normal";
      stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
        ...binding,
        mode,
        allowMcp: nextAllow,
        allowLocalMcp: nextAllow,
        allowCloudMcp: nextAllow,
      });
      if (mode === "normal") {
        stateDb.updateSettings({ allowLocalMcp: true, allowMcp: true });
      }
      if (profile.auth) {
        const fresh = await this.ctx.account.freshAuth(profile).catch(() => profile);
        await this.config.cloud
          .updateDevice(profile.serverUrl, fresh.auth!.accessToken, binding.deviceId, {
            modeHint: mode,
            ...(mode === "encrypted" ? { e2ePublicKeyHint: binding.e2ePublicKey } : {}),
          })
          .catch((error) => this.ctx.hostLifecycle.log("warn", `device mode update failed: ${String(error)}`));
      }
      await this.ctx.localMcpCoordinator.syncServer();
      this.ctx.hostBus.emit("device:settings_changed");
      this.ctx.hostBus.emit("status:changed");
      if (wasConnected || binding.enrollOnline) {
        try {
          await this.connectInternal(true);
        } catch (err) {
          throw classifyCloudError(err);
        }
      }
    });
  }

  async reconnectForProxyChange(): Promise<void> {
    const profile = this.ctx.account.activeProfile();
    const shouldReconnect =
      Boolean(profile?.binding?.enrollOnline) &&
      (this.remoteService !== null ||
        this.connectionState === "connecting" ||
        this.connectionState === "error");
    if (!shouldReconnect) return;
    await this.disconnectInternal();
    this.retryDelay = REMOTE_RETRY_INITIAL_MS;
    void this.connectInternal(false);
  }

  async maybeAutoConnect(options?: { allowFullLogoutOnRevoked?: boolean }): Promise<void> {
    const profile = this.ctx.account.activeProfile();
    if (!profile?.auth || !profile.binding?.enrollOnline) return;
    await this.ctx.hostLifecycle
      .exclusive(async () => {
        if (this.isConnected) return;
        await this.connectInternal(false, options);
      })
      .catch(() => undefined);
  }

  async latestRouterTokens(): Promise<RouterTokenEntry[]> {
    const profile = this.ctx.account.activeProfile();
    const binding = profile?.binding;
    if (!profile || !binding?.deviceSecret) {
      throw new MeshCallError("failed_precondition", "Device is not enrolled online", {
        retryable: false,
        details: { reason: "not_enrolled" },
      });
    }
    const tokens = await this.config.cloud.fetchRouterTokens(
      profile.serverUrl,
      binding.deviceId,
      binding.deviceSecret,
    );
    if (tokens.device_name !== undefined || tokens.device_color !== undefined) {
      this.reconcileServerAppearance({
        name: tokens.device_name,
        color: tokens.device_color,
        hasColor: tokens.device_color !== undefined,
      });
    }
    const entries = tokens.tokens;
    const entry = entries[0];
    if (!entry) {
      throw new MeshCallError("unavailable", "Control plane returned no router tokens", {
        retryable: true,
      });
    }
    this.routerToken = { token: entry.token, expiresAtMs: Date.parse(entry.expires_at) };
    return entries;
  }

  private async performRemoteLogoutInternal(profile: ProfileRecord, reason: string): Promise<void> {
    this.ctx.hostLifecycle.log(
      "warn",
      "remote device credentials revoked or signed out remotely; destroying local credentials and returning offline",
      { reason, profile_id: profile.profileId },
    );
    await this.disconnectInternal();
    const auth = profile.auth;
    if (auth?.refreshToken) {
      await this.config.cloud
        .logoutToken(profile.serverUrl, auth.refreshToken, auth.accessToken)
        .catch(() => undefined);
    }
    this.ctx.storage.stateDb.deleteProfile(profile.profileId);
    this.ctx.account.clearPendingLogin();
    this.routerToken = null;
    this.ctx.account.bumpRemoteLogoutSeq();
    await this.ctx.hostLifecycle.syncLocalInstance().catch(() => undefined);
    await this.ctx.localMcpCoordinator.syncServer().catch(() => undefined);
    this.setConnection("offline");
  }

  scheduleHandleRevoked(
    profileId: string,
    generation: number,
    reason: string = "credentials_revoked",
  ): void {
    void this.ctx.hostLifecycle
      .exclusive(async () => {
        if (this.ctx.hostLifecycle.isStopping || generation !== this.remoteGeneration) return;
        const profile = this.ctx.account.activeProfile();
        if (!profile || profile.profileId !== profileId) return;
        await this.performRemoteLogoutInternal(profile, reason);
      })
      .catch(() => undefined);
  }

  forceLogout(reason?: string): void {
    const profile = this.ctx.account.activeProfile();
    if (!profile) return;
    const generation = this.remoteGeneration;
    const effectiveReason = reason?.trim() || "remote_logout";
    const timer = setTimeout(() => {
      this.scheduleHandleRevoked(profile.profileId, generation, effectiveReason);
    }, 15);
    timer.unref();
  }

  async connectInternal(
    throwOnError: boolean,
    options?: { allowFullLogoutOnRevoked?: boolean },
  ): Promise<void> {
    const profile = this.ctx.account.activeProfile();
    const binding = profile?.binding;
    if (!profile || !profile.auth || !binding?.enrollOnline) return;
    await this.disconnectInternal();
    const generation = ++this.remoteGeneration;
    const connectStartedAt = Date.now();
    this.setConnection("connecting");
    try {
      const entries = await this.latestRouterTokens();
      if (this.ctx.hostLifecycle.isStopping || generation !== this.remoteGeneration) return;
      const fiber = this.ctx.use(RemoteMeshService, {
        profile,
        binding,
        initialTokens: entries,
        getCachedRouterToken: () => this.routerToken,
        fetchLatestRouterTokens: () => this.latestRouterTokens(),
        isRevokedCredentialsError: isRevokedDeviceCredentialsError,
        onRevoked: (profileId) => this.scheduleHandleRevoked(profileId, generation),
        ...(this.config.buildRemoteMesh ? { buildRemoteMesh: this.config.buildRemoteMesh } : {}),
        deviceAdminService: this.ctx.rpcServices.deviceAdminService,
        businessServices: this.ctx.rpcServices.businessServices,
        gate: this.ctx.security.gate,
      });
      this.remoteFiber = fiber;
      let service: RemoteMeshService;
      try {
        service = await fiber;
      } catch (serveErr) {
        if (this.remoteFiber === fiber) {
          this.remoteFiber = null;
          this.remoteService = null;
        }
        await fiber.dispose().catch(() => undefined);
        throw serveErr;
      }
      if (this.ctx.hostLifecycle.isStopping || generation !== this.remoteGeneration) {
        if (this.remoteFiber === fiber) {
          this.remoteFiber = null;
          this.remoteService = null;
        }
        await fiber.dispose().catch(() => undefined);
        return;
      }
      this.remoteService = service;
      this.retryDelay = REMOTE_RETRY_INITIAL_MS;
      this.setConnection("online");
      this.ctx.get("telemetry")?.reporter.recordConnectionResult({
        connection: "cloud",
        outcome: "ok",
        latencyMs: Date.now() - connectStartedAt,
      });
      this.ctx.hostLifecycle.log("info", "remote mesh online", { mode: binding.mode });
    } catch (error) {
      if (!throwOnError && isRevokedDeviceCredentialsError(error)) {
        if (options?.allowFullLogoutOnRevoked !== false) {
          await this.performRemoteLogoutInternal(profile, "credentials_revoked");
          return;
        }
        this.ctx.hostLifecycle.log(
          "warn",
          "stale device binding revoked before fresh login; clearing local binding for re-enrollment",
        );
        this.ctx.storage.stateDb.clearProfileBinding(profile.profileId);
        this.routerToken = null;
        await this.ctx.hostLifecycle.syncLocalInstance().catch(() => undefined);
        await this.ctx.localMcpCoordinator.syncServer().catch(() => undefined);
        this.setConnection("offline");
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.ctx.get("telemetry")?.reporter.recordConnectionResult({
        connection: "cloud",
        outcome: "error",
        latencyMs: Date.now() - connectStartedAt,
        errorCode: classifyRuntimeErrorCode(error),
      });
      this.setConnection("error", message);
      this.ctx.hostLifecycle.log("warn", `remote connect failed: ${message}`);
      if (throwOnError) throw error;
      this.scheduleRetry();
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.ctx.hostLifecycle.isStopping) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(delay * 2, REMOTE_RETRY_MAX_MS);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.maybeAutoConnect();
    }, delay);
    this.retryTimer.unref();
  }

  async disconnectInternal(): Promise<void> {
    this.remoteGeneration += 1;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const fiber = this.remoteFiber;
    this.remoteFiber = null;
    this.remoteService = null;
    this.routerToken = null;
    await fiber?.dispose().catch(() => undefined);
  }
}

declare module "cordis" {
  interface Context {
    remoteConnection: RemoteConnectionService;
  }
}
