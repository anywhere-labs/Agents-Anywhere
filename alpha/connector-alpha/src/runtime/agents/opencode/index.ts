/**
 * Public surface of the OpenCode V2 native AAP adapter.
 */

export {
  OpenCodeAgentAdapter,
  type OpenCodeAdapterSseOptions,
  type OpenCodeAgentAdapterOptions,
} from "./adapter.js";
export {
  OpenCodeCatalogCache,
  OpenCodeClient,
  OpenCodeHttpError,
  redactSecrets,
  toAapError,
  type FetchLike,
  type OcCatalog,
  type OcRequestOptions,
  type OpenCodeCatalogCacheOptions,
  type OpenCodeClientOptions,
} from "./http-client.js";
export {
  OPENCODE_MIN_VERSION,
  compareSemver,
  isLoopbackHost,
  opencodeServiceJsonPath,
  parseServiceRegistration,
  resolveAttachConnection,
  type AttachConnection,
  type AttachResolveOptions,
} from "./service-discovery.js";
export {
  SPAWN_KILL_GRACE_MS,
  SPAWN_START_TIMEOUT_MS,
  spawnOpenCodeServe,
  type ChildProcessLike,
  type SpawnOpenCodeServeOptions,
  type SpawnedServe,
} from "./launcher.js";
export {
  OPENCODE_SSE_TYPES,
  OpenCodeEventStream,
  parseSseBuffer,
  parseSseFrame,
  type OpenCodeEventStreamOptions,
  type ParsedSseFrame,
  type StreamProbeVerdict,
} from "./events.js";
export {
  OpenCodeSessionProjection,
  buildTurns,
  createSessionProjection,
  type BuildTurnsOptions,
  type OcSessionProjection,
} from "./projection.js";
export * from "./mappers.js";
export * from "./types.js";
