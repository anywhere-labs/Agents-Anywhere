export { WorkBuddyAgentAdapter, type WorkBuddyAdapterOptions } from "./adapter.js";
export {
  WorkBuddyChannel,
  openWorkBuddyEnvelope,
  resolveScopeKey,
  sealWorkBuddyEnvelope,
  type WorkBuddyChannelCredentials,
  type WorkBuddyChannelOptions,
  type WorkBuddyEnvelope,
  type WorkBuddyRemoteEvent,
  type WorkBuddyTargetInfo,
  type WorkBuddyTransport,
} from "./channel.js";
export { LocalWorkBuddyJsonlStore, parseWorkBuddyJsonlTools, type LocalToolDetail } from "./local-jsonl.js";
export {
  WorkBuddyTimelineStore,
  applyStreamChunkToTurn,
  convertContentPartsToWorkBuddyBlocks,
  mapPendingToInteraction,
  mapPlanToChecklist,
  mapQueueItemsToQueuedMessages,
  mapRequestToTurn,
} from "./model.js";
export {
  WbipcClient,
  WbipcError,
  computeWbipcProof,
  computeWbipcTicketId,
  encodeWbipcTranscript,
  normalizeWbipcConnectPath,
  probeWorkBuddyInstallation,
  readWbipcDiscovery,
  readWorkBuddyAccountViaWbipc,
  readWorkBuddyLocalDeviceId,
  resolveWorkBuddyConfigDir,
  workBuddyDiscoveryPath,
  type ConnectWbipcOptions,
  type ProbeWorkBuddyOptions,
  type WbipcClientLike,
  type WbipcDiscoveryRecord,
  type WorkBuddyInstallationProbe,
} from "./wbipc-client.js";
