/**
 * `ConnectorRpcServicesService`: Cordis v4 service (`"rpcServices"`) assembling
 * all 7 business MeshCall services (`aap.v1.Agents`, `aap.v1.Sessions`,
 * `aa.v3.Agents`, `aa.v3.Device`, `aa.v3.Terminals`, `aa.v3.Previews`,
 * `aa.v3.Logs`) plus `aa.v3.LocalAdmin` and `aa.v3.DeviceAdmin` from Cordis-
 * injected dependencies, and wiring `DeviceService` watcher fan-out to `hostBus`.
 */

import { Context, Service } from "cordis";

import { getCurrentCaller, type CallerIdentity } from "../../common/caller.js";
import type { AppChannel } from "../../common/channel.js";
import { resolveOnlineDeviceName } from "../../common/device-name.js";
import { createAapMeshServices } from "../../contracts/timeline-types.js";
import { AGENT_CATALOG } from "../../runtime/agents/agent-catalog.js";
import type { LanEndpointSpec } from "../../runtime/lan/index.js";
import type { DeviceGate } from "../../security/device-gate.js";
import { AgentsService } from "../../services/agents-service.js";
import {
  DeviceAdminService,
  type DeviceAdminController,
} from "../../services/device-admin-service.js";
import { DeviceService } from "../../services/device-service.js";
import {
  LocalAdminService,
  type LocalAdminController,
} from "../../services/local-admin-service.js";
import { LogsService } from "../../services/logs-service.js";
import { PreviewsService } from "../../services/previews-service.js";
import { TerminalsService } from "../../services/terminals-service.js";
import "./account-plugin.js";
import "./host-bus.js";
import "./infra-plugin.js";
import "./pairing-plugin.js";
import "./remote-update-plugin.js";
import "./telemetry-plugin.js";

export interface ConnectorRpcServicesConfig {
  readonly dataDir: string;
  readonly connectorVersion: string;
  readonly channel: AppChannel;
  readonly optionDeviceName?: string;
  readonly fetchImpl?: typeof fetch;
  readonly localAdminController: LocalAdminController;
  readonly deviceAdminController: DeviceAdminController;
  readonly getInternalListeningPorts: () => number[];
  readonly getAdvertisedLanEndpoints: () => LanEndpointSpec[];
  readonly onDriveUploadProgress: (event: {
    fileId: string;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond: number | null;
  }) => void;
}

export class ConnectorRpcServicesService extends Service {
  static readonly name = "rpcServices";
  static readonly inject = [
    "storage",
    "security",
    "agentConfig",
    "terminals",
    "previews",
    "hub",
    "hostBus",
    "account",
    "pairing",
    "hostRemoteUpdate",
  ] as const;

  readonly deviceService: DeviceService;
  readonly localAdminService: LocalAdminService;
  readonly deviceAdminService: DeviceAdminService;
  readonly businessServices: readonly object[];
  readonly lanBusinessServices: readonly object[];

  constructor(ctx: Context, config: ConnectorRpcServicesConfig) {
    super(ctx, "rpcServices");

    const { stateDb, cacheDb, logStore } = ctx.storage;
    const { gate, sas } = ctx.security;
    const hub = ctx.hub.hub;
    const telemetry = ctx.get("telemetry")?.reporter;

    const resolveCaller = (rpcCtx: Parameters<DeviceGate["getCaller"]>[0]): CallerIdentity =>
      gate.getCaller(rpcCtx) ?? getCurrentCaller() ?? gate.resolveCaller("remote", rpcCtx);

    const [aapAgents, aapSessions] = createAapMeshServices(hub);
    const agents = new AgentsService({
      hub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      agentConfig: ctx.agentConfig.engine,
      resolveCaller,
      ...(telemetry ? { telemetry } : {}),
    });
    const terminals = new TerminalsService({
      terminals: ctx.terminals.manager,
      stateDb,
      resolveCaller,
    });
    const device = new DeviceService({
      stateDb,
      dataDir: config.dataDir,
      connectorVersion: config.connectorVersion,
      ...(config.optionDeviceName ? { deviceName: config.optionDeviceName } : {}),
      resolveCaller,
      onRevokeClient: (clientPubKey, profileId) => {
        gate.revokeClient(profileId, clientPubKey);
      },
      onSessionMetaChanged: (sessionId) => hub.notifySessionMetaChanged(sessionId),
      onSessionArchive: async (sessionId, archived, alsoAgent) => {
        await hub.archiveSession({ session_id: sessionId, archived, also_agent: alsoAgent });
      },
      onSessionRename: async (sessionId, title, alsoAgent) => {
        await hub.renameSession({ session_id: sessionId, title, also_agent: alsoAgent }, {});
      },
      onExportSessionContext: (request, deviceName, callCtx) =>
        hub.exportSessionContext(request, deviceName, callCtx),
      onSettingsChanged: (changed) => {
        if (changed?.deviceNameChanged && stateDb.getSettings().deviceName === null) {
          const fallbackName = resolveOnlineDeviceName({
            optionDeviceName: config.optionDeviceName,
          });
          const profile = ctx.account.activeProfile();
          if (profile?.binding && profile.binding.deviceName !== fallbackName) {
            stateDb.upsertProfileBinding(profile.profileId, profile.serverUrl, profile.userId, {
              ...profile.binding,
              deviceName: fallbackName,
            });
          }
          stateDb.markPendingCloudAppearanceSync({ name: true });
        }
        ctx.hostBus.emit("settings:changed", {
          ...(changed?.deviceNameChanged ? { deviceNameChanged: true } : {}),
          ...(changed?.deviceColorChanged ? { deviceColorChanged: true } : {}),
          ...(changed?.telemetryEnabledChanged ? { telemetryEnabledChanged: true } : {}),
        });
        ctx.hostBus.emit("status:changed");
      },
      onProjectsChanged: () => {
        ctx.hostBus.emit("projects:changed");
      },
      getRemoteUpdateState: () => ctx.hostRemoteUpdate.getState(),
      onRemoteUpdateCommand: (action) => ctx.hostRemoteUpdate.dispatchCommand(action),
      onDriveUploadProgress: config.onDriveUploadProgress,
      lanPeers: ctx.pairing.lanPeers,
      getLanEndpoints: config.getAdvertisedLanEndpoints,
      getOrchesInstallerOptions: () => ({ channel: config.channel }),
      ...(config.fetchImpl ? { fetchImpl: config.fetchImpl } : {}),
    });
    this.deviceService = device;

    const logs = new LogsService({ logStore, resolveCaller });
    const previews = new PreviewsService({
      previews: ctx.previews.manager,
      resolveCaller,
      getExcludedPorts: config.getInternalListeningPorts,
    });

    this.businessServices = [aapAgents, aapSessions, agents, terminals, device, logs, previews];
    // LanMesh never exposes cloud FRP Previews, LocalAdmin, or DeviceAdmin.
    this.lanBusinessServices = [aapAgents, aapSessions, agents, terminals, device, logs];

    this.localAdminService = new LocalAdminService({
      controller: config.localAdminController,
      resolveCaller: (rpcCtx) =>
        gate.getCaller(rpcCtx) ?? getCurrentCaller() ?? gate.resolveCaller("local", rpcCtx),
    });
    this.deviceAdminService = new DeviceAdminService({
      pairing: sas,
      controller: config.deviceAdminController,
      connectorVersion: config.connectorVersion,
      resolveCaller: (rpcCtx) =>
        gate.getCaller(rpcCtx) ?? getCurrentCaller() ?? gate.resolveCaller("remote", rpcCtx),
    });
  }

  [Service.init](): void {
    this.ctx.hostBus.on("device:settings_changed", () => {
      this.deviceService.notifySettingsChanged();
    });
    this.ctx.hostBus.on("device:paired_clients_changed", () => {
      this.deviceService.notifyPairedClientsChanged();
    });
    this.ctx.hostBus.on("device:projects_changed", () => {
      this.deviceService.notifyProjectsChanged();
    });
    this.ctx.hostBus.on("device:update_changed", () => {
      this.deviceService.notifyUpdateChanged();
    });
  }
}

declare module "cordis" {
  interface Context {
    rpcServices: ConnectorRpcServicesService;
  }
}
