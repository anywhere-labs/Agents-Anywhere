/**
 * Desktop main-process Cordis v4 architecture barrel exports.
 */

export { DesktopBusService, type DesktopBusEventName, type DesktopBusEvents, type SettingsChangedEvent } from "./desktop-bus.js";
export {
  DesktopConnectorService,
  DesktopNetworkPolicyService,
  DesktopSettingsService,
  DesktopUpdatesService,
  originOf,
  wsHostOf,
  type DesktopConnectorServiceConfig,
  type DesktopSettingsServiceConfig,
  type DesktopUpdatesServiceConfig,
} from "./core-services.js";
export {
  isActivePairing,
  isCompatibleConnectorVersion,
  isPidAlive,
  killUnresponsiveConnectorPid,
  parseStderrStructuredError,
  PROBE_TIMEOUT_MS,
  probeDiscovery,
  readDiscovery,
  readLock,
  READY_TIMEOUT_MS,
  resolveEffectiveStatusDeviceName,
  shutdownExistingConnectorForReplace,
  spawnManagedConnector,
  STOP_TIMEOUT_MS,
  terminateConnectorChild,
  waitForAttachedConnectorExit,
  type ConnectorLockFile,
  type ConnectorReadyPayload,
  type ConnectorSpawnError,
  type LocalAdminDiscoveryFile,
  type SpawnManagedConnectorOptions,
} from "./connector-process.js";
export {
  createLocalAdminSession,
  type ActiveLocalAdminSession,
  type LocalAdminSessionHooks,
} from "./connector-session.js";
export {
  appUrl,
  DesktopWindowService,
  safeOpenExternal,
  type DesktopWindowServiceConfig,
} from "./window-service.js";
export {
  DesktopSecretsService,
  type DesktopSecretsServiceConfig,
} from "./secrets-service.js";
export {
  DesktopNotificationsService,
  type DesktopNotificationsServiceConfig,
} from "./notifications-plugin.js";
export {
  DesktopTrayAndMenuService,
  type DesktopTrayAndMenuServiceConfig,
} from "./tray-menu-plugin.js";
export {
  DesktopProtocolPlugin,
  type DesktopProtocolPluginConfig,
} from "./protocol-plugin.js";
export {
  DesktopIpcPlugin,
  type DesktopIpcPluginConfig,
} from "./ipc-plugin.js";
