/**
 * Wire types for the OpenCode V2 HTTP + SSE surface (2.6.7) plus small type guards.
 *
 * Only the fields the adapter actually reads are declared; unknown fields are ignored.
 * This directory must stay free of Cordis services and AGENT_CATALOG imports.
 */

export type JsonRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function asStr(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asArr<T = unknown>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

export function asNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** GET /api/info */
export interface OcInfo {
  version: string;
  pid: number;
  hostname?: string;
  urls?: string[];
  paths?: { tmp?: string };
  capabilities?: JsonRecord;
}

export function parseOcInfo(raw: unknown): OcInfo | null {
  if (!isRecord(raw)) return null;
  const version = asStr(raw.version);
  const pid = asInt(raw.pid);
  if (!version || pid === undefined || pid < 0) return null;
  return {
    version,
    pid,
    ...(typeof raw.hostname === "string" ? { hostname: raw.hostname } : {}),
    ...(Array.isArray(raw.urls) ? { urls: asArr<string>(raw.urls) } : {}),
    ...(isRecord(raw.paths) ? { paths: raw.paths as { tmp?: string } } : {}),
    ...(isRecord(raw.capabilities) ? { capabilities: raw.capabilities } : {}),
  };
}

/** Registration file written by `opencode serve --service` (`<XDG_STATE_HOME>/opencode/service.json`). */
export interface OcServiceRegistration {
  id?: string;
  version?: string;
  url: string;
  pid: number;
  password?: string;
}

export interface OcLocation {
  directory: string;
}

export interface OcModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface OcSessionTime {
  created?: number;
  updated?: number;
  busy?: number;
  idle?: number;
  viewed?: number;
  archived?: number;
}

export interface OcSessionTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

/** PublicSessionInfo (GET /api/session, GET /api/session/:id). */
export interface OcSessionInfo {
  id: string;
  parentID?: string;
  fork?: boolean;
  projectID?: string;
  agent?: string;
  model?: OcModelRef;
  cost?: number;
  tokens?: OcSessionTokens;
  outcome?: string;
  time: OcSessionTime;
  title?: string;
  location?: OcLocation;
  subpath?: string;
  metadata?: JsonRecord;
  permissions?: unknown[];
  revert?: unknown;
}

export function isOcSessionInfo(value: unknown): value is OcSessionInfo {
  return isRecord(value) && asStr(value.id) !== "" && isRecord(value.time);
}

export interface OcPromptFile {
  uri: string;
  source?: unknown;
  name?: string;
  description?: string;
  mention?: unknown;
}

export interface OcErrorInfo {
  code?: string | number;
  message?: string;
  retryable?: boolean;
}

export interface OcAssistantToolStateObject extends JsonRecord {
  status?: string;
  input?: unknown;
  content?: unknown;
  error?: unknown;
  metadata?: unknown;
}

export interface OcAssistantTextContent {
  type: "text";
  text?: string;
  native?: unknown;
}

export interface OcAssistantReasoningContent {
  type: "reasoning";
  text?: string;
  native?: unknown;
  time?: { created?: number; completed?: number };
}

export interface OcAssistantToolContent {
  type: "tool";
  id?: string;
  name?: string;
  executed?: boolean;
  native?: unknown;
  state?: string | OcAssistantToolStateObject;
  time?: { created?: number; ran?: number; completed?: number };
}

export interface OcGenericContent extends JsonRecord {
  type?: string;
}

export type OcAssistantContent =
  | OcAssistantTextContent
  | OcAssistantReasoningContent
  | OcAssistantToolContent
  | OcGenericContent;

export interface OcMessageTime {
  created?: number;
  firstToken?: number;
  streamed?: number;
  completed?: number;
}

/** Session message union (GET /api/session/:id/message). */
export interface OcMessage extends JsonRecord {
  id: string;
  type: string;
  time: OcMessageTime;
  metadata?: JsonRecord;
  text?: string;
  files?: OcPromptFile[];
  content?: OcAssistantContent[];
  agent?: string;
  model?: OcModelRef;
  finish?: string;
  error?: OcErrorInfo;
  shellID?: string;
  command?: string;
  status?: string;
  exit?: number;
  output?: string;
  outcome?: string;
  description?: string;
  skill?: string;
  name?: string;
  previous?: unknown;
}

export function isOcMessage(value: unknown): value is OcMessage {
  return isRecord(value) && asStr(value.id) !== "" && asStr(value.type) !== "";
}

export interface OcCursor {
  previous?: string | null;
  next?: string | null;
}

export interface OcListResponse<T> {
  data: T[];
  cursor?: OcCursor;
}

export interface OcDataResponse<T> {
  data: T;
}

/** Permission.Request */
export interface OcPermissionRequest {
  id: string;
  sessionID?: string;
  action?: string;
  resources?: string[];
  save?: string[];
  metadata?: JsonRecord;
  source?: unknown;
  message?: string;
}

/** Form field (tagged union on `type`, fields optional in practice). */
export interface OcFormOption {
  value?: string;
  label?: string;
  description?: string;
}

export interface OcFormField extends JsonRecord {
  type?: string;
  key?: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: unknown;
  options?: Array<OcFormOption | string>;
  custom?: boolean;
  placeholder?: string;
  default?: unknown;
  url?: string;
}

export interface OcFormInfo {
  id: string;
  sessionID?: string;
  title?: string;
  metadata?: JsonRecord;
  fields?: OcFormField[];
}

/** Inbox item (GET /api/session/:id/inbox) — only the user variant carries prompt payload. */
export interface OcInboxItem {
  id: string;
  sessionID?: string;
  type: string;
  payload?: {
    text?: string;
    files?: OcPromptFile[];
    metadata?: JsonRecord;
    [key: string]: unknown;
  };
  delivery?: "steer" | "queue";
  time?: { created?: number };
}

export interface OcAgentInfo {
  id: string;
  name?: string;
  description?: string;
  mode?: string;
  hidden?: boolean;
  model?: OcModelRef;
  system?: string;
  [key: string]: unknown;
}

export interface OcModelVariant {
  id: string;
  [key: string]: unknown;
}

export interface OcModelInfo {
  id: string;
  modelID?: string;
  providerID: string;
  name?: string;
  variants?: OcModelVariant[];
  enabled?: boolean;
  status?: string;
  type?: string;
  limit?: { context?: number; input?: number; output?: number };
  [key: string]: unknown;
}

export interface OcCommandInfo {
  name: string;
  description?: string;
}

/** GET /api/event frame payload. `server.connected` has no `created`. */
export interface OcEvent {
  id?: string;
  type: string;
  created?: number;
  data?: JsonRecord;
  location?: OcLocation;
  metadata?: JsonRecord;
  durable?: { aggregateID?: string; seq?: number; version?: number };
  [key: string]: unknown;
}

export function isOcEvent(value: unknown): value is OcEvent {
  return isRecord(value) && asStr(value.type) !== "";
}

export type FetchLike = typeof fetch;

export interface OpenCodeAdapterSseOptions {
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  idleTimeoutMs?: number;
  maxConsecutiveFailures?: number;
}

export interface OpenCodeAgentAdapterOptions {
  agentId?: string;
  agentTitle?: string;
  command?: string;
  defaultCwd?: string;
  env?: NodeJS.ProcessEnv;
  onStderr?: (line: string) => void;
  onExit?: (reason: string) => void;
  signal?: AbortSignal;
  attach?: "auto" | "never";
  spawn?: "auto" | "never";
  fetchImpl?: FetchLike;
  spawnImpl?: typeof import("node:child_process").spawn;
  killImpl?: import("./launcher.js").SpawnOpenCodeServeOptions["killImpl"];
  readFile?: (filePath: string) => Promise<string>;
  homedir?: string;
  now?: () => number;
  randomBytes?: (n: number) => Buffer;
  tempRoot?: string;
  serviceJsonPath?: string;
  attachTimeoutMs?: number;
  startupTimeoutMs?: number;
  listPollMs?: number;
  catalogTtlMs?: number;
  catalogMaxEntries?: number;
  sse?: OpenCodeAdapterSseOptions;
}
