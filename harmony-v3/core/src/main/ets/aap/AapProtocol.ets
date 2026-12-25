import { JsonObject, JsonValue } from "meshcall";
import { makeBridgeMessage } from "../bridge/NativeBridgeProtocol";

export const AAP_AGENTS_SERVICE: string = "aap.v1.Agents";
export const AAP_SESSIONS_SERVICE: string = "aap.v1.Sessions";

export const AAP_METHOD_CREATE: string = "create";
export const AAP_METHOD_SEND: string = "send";
export const AAP_METHOD_WATCH: string = "watch";
export const AAP_METHOD_WATCH_SESSIONS: string = "watch_sessions";
export const AAP_METHOD_INTERACT: string = "interact";
export const AAP_METHOD_INSPECT_CONTEXT: string = "inspect_context";

let aapClientIdSeq: number = 0;

/**
 * Generates a collision-resistant ASCII client ID for AAP `client_request_id` and `client_msg_id`
 * without relying on HarmonyOS-only native kits so the same helper runs in unit tests too.
 */
export function createAapClientId(prefix: string = "hm"): string {
  aapClientIdSeq += 1;
  const ts: string = Date.now().toString(36);
  const seq: string = aapClientIdSeq.toString(36);
  const randA: string = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
  const randB: string = Math.floor(Math.random() * 0x100000000).toString(16).padStart(8, "0");
  const cleanPrefix: string = prefix.trim().length > 0 ? prefix.trim() : "hm";
  return cleanPrefix + "-" + ts + "-" + seq + "-" + randA + randB;
}

/**
 * Deterministic `initial_send.client_msg_id` derived from `clientRequestId` (mirrors iOS
 * `AAPSessionsClient.create`), ensuring retries reuse the exact same message deduplication key.
 */
export function deriveInitialClientMsgId(clientRequestId: string): string {
  const trimmed: string = clientRequestId.trim();
  if (trimmed.length === 0) {
    return createAapClientId("msg");
  }
  return trimmed + ":init";
}

export function buildAapTextPart(text: string): JsonValue {
  const part: JsonObject = new Map<string, JsonValue>();
  part.set("type", JsonValue.fromString("text"));
  part.set("text", JsonValue.fromString(text));
  return JsonValue.fromObject(part);
}

/**
 * Builds an exact AAP v1 `aap.v1.Sessions/create` payload, embedding `initial_send`
 * (`client_msg_id` + `parts`) whenever `initialPrompt` has non-whitespace content.
 */
export function buildAapCreateSessionRequest(
  agentId: string,
  cwd: string,
  initialPrompt: string,
  clientRequestId: string,
  initialClientMsgId?: string,
  selections?: Map<string, string>,
): JsonValue {
  const stableRequestId: string =
    clientRequestId.trim().length > 0 ? clientRequestId.trim() : createAapClientId("req");
  const req: JsonObject = new Map<string, JsonValue>();
  req.set("client_request_id", JsonValue.fromString(stableRequestId));
  if (agentId.length > 0) {
    req.set("agent", JsonValue.fromString(agentId));
  }
  const trimmedCwd: string = cwd.trim();
  if (trimmedCwd.length > 0) {
    req.set("cwd", JsonValue.fromString(trimmedCwd));
  }
  if (selections !== undefined && selections.size > 0) {
    const selObj: JsonObject = new Map<string, JsonValue>();
    selections.forEach((value: string, key: string) => {
      selObj.set(key, JsonValue.fromString(value));
    });
    req.set("selections", JsonValue.fromObject(selObj));
  }
  if (initialPrompt.trim().length > 0) {
    const resolvedMsgId: string =
      initialClientMsgId !== undefined && initialClientMsgId.trim().length > 0
        ? initialClientMsgId.trim()
        : deriveInitialClientMsgId(stableRequestId);
    const initialSend: JsonObject = new Map<string, JsonValue>();
    initialSend.set("client_msg_id", JsonValue.fromString(resolvedMsgId));
    initialSend.set("parts", JsonValue.fromArray([buildAapTextPart(initialPrompt)]));
    req.set("initial_send", JsonValue.fromObject(initialSend));
  }
  return JsonValue.fromObject(req);
}

/**
 * Extracts the created session ID from `aap.v1.Sessions/create`.
 * Prefers the authoritative nested `session.id` returned by Connector's `CreateSessionResponse`,
 * falling back to top-level `session_id` / `id` only when absent.
 */
export function extractCreatedSessionId(rawResponse: JsonValue): string {
  const obj: JsonObject | undefined = rawResponse.asObject();
  if (obj === undefined) {
    return "";
  }
  const nestedId: string | undefined = obj.get("session")?.asObject()?.get("id")?.asString();
  if (nestedId !== undefined && nestedId.trim().length > 0) {
    return nestedId.trim();
  }
  const topSessionId: string | undefined = obj.get("session_id")?.asString();
  if (topSessionId !== undefined && topSessionId.trim().length > 0) {
    return topSessionId.trim();
  }
  const topId: string | undefined = obj.get("id")?.asString();
  if (topId !== undefined && topId.trim().length > 0) {
    return topId.trim();
  }
  return "";
}

/**
 * Builds an exact AAP v1 `aap.v1.Sessions/send` payload (`session_id`, `client_msg_id`, `parts`,
 * and optional `delivery`).
 */
export function buildAapSendRequest(
  sessionId: string,
  text: string,
  clientMsgId: string,
  delivery: string = "auto",
): JsonValue {
  const stableMsgId: string =
    clientMsgId.trim().length > 0 ? clientMsgId.trim() : createAapClientId("msg");
  const req: JsonObject = new Map<string, JsonValue>();
  req.set("session_id", JsonValue.fromString(sessionId));
  req.set("client_msg_id", JsonValue.fromString(stableMsgId));
  req.set("parts", JsonValue.fromArray([buildAapTextPart(text)]));
  if (delivery.length > 0) {
    req.set("delivery", JsonValue.fromString(delivery));
  }
  return JsonValue.fromObject(req);
}

/**
 * Builds an exact AAP v1 `aap.v1.Sessions/interact` payload (`session_id`, `interaction_id`,
 * `action_id`, and optional non-null `input`).
 */
export function buildAapInteractRequest(
  sessionId: string,
  interactionId: string,
  actionId: string,
  input?: JsonValue,
): JsonValue {
  const req: JsonObject = new Map<string, JsonValue>();
  req.set("session_id", JsonValue.fromString(sessionId));
  req.set("interaction_id", JsonValue.fromString(interactionId));
  req.set("action_id", JsonValue.fromString(actionId));
  if (input !== undefined && !input.isNull) {
    req.set("input", input);
  }
  return JsonValue.fromObject(req);
}

/**
 * Builds an AAP v1 `aap.v1.Sessions/watch` request payload.
 */
export function buildAapWatchRequest(
  sessionId: string,
  maxTurns?: number,
  includeCommands?: boolean,
  slotKinds?: Array<string>,
): JsonValue {
  const req: JsonObject = new Map<string, JsonValue>();
  req.set("session_id", JsonValue.fromString(sessionId));
  if (maxTurns !== undefined && maxTurns > 0) {
    req.set("max_turns", JsonValue.fromNumber(maxTurns));
  }
  if (includeCommands !== undefined) {
    req.set("include_commands", JsonValue.fromBool(includeCommands));
  }
  if (slotKinds !== undefined && slotKinds.length > 0) {
    const arr: Array<JsonValue> = [];
    for (let i = 0; i < slotKinds.length; i++) {
      arr.push(JsonValue.fromString(slotKinds[i]));
    }
    req.set("slot_kinds", JsonValue.fromArray(arr));
  }
  return JsonValue.fromObject(req);
}

/**
 * Builds an exact AAP v1 `aap.v1.Agents/inspect_context` payload so a not-yet-created conversation
 * can list the selected agent's real model / thinking / permission `selections`.
 */
export function buildAapInspectContextRequest(
  agentId: string,
  cwd: string,
  draftSelections?: Map<string, string>,
): JsonValue {
  const req: JsonObject = new Map<string, JsonValue>();
  if (agentId.length > 0) {
    req.set("agent", JsonValue.fromString(agentId));
  }
  const trimmedCwd: string = cwd.trim();
  if (trimmedCwd.length > 0) {
    req.set("cwd", JsonValue.fromString(trimmedCwd));
  }
  if (draftSelections !== undefined && draftSelections.size > 0) {
    const draftObj: JsonObject = new Map<string, JsonValue>();
    draftSelections.forEach((value: string, key: string) => {
      draftObj.set(key, JsonValue.fromString(value));
    });
    req.set("draft_selections", JsonValue.fromObject(draftObj));
  }
  return JsonValue.fromObject(req);
}

/**
 * Maps one raw `aap.v1.Sessions/watch` wire `WatchEvent` to an `aa.native/3` WebView bridge
 * message by inspecting `rawWatchEvent.type`:
 * - `type === "snapshot"`: unwraps `rawWatchEvent.snapshot` into `aap.snapshot` (used for both
 *   initial snapshot frames and subsequent reconnect/epoch-reset snapshots).
 * - Any other non-empty `type`: forwards the untouched `WatchEvent` as `aap.event`.
 * Returns `null` if the frame is malformed (e.g. non-object, empty `type`, or `snapshot` event
 * missing an object `snapshot` payload).
 */
export function mapAapWatchEventToBridgeMessage(
  deviceId: string,
  sessionId: string,
  rawWatchEvent: JsonValue,
): JsonValue | null {
  const obj: JsonObject | undefined = rawWatchEvent.asObject();
  if (obj === undefined) {
    return null;
  }
  const eventType: string = obj.get("type")?.asString() ?? "";
  if (eventType.length === 0) {
    return null;
  }
  if (eventType === "snapshot") {
    const snapshot: JsonValue | undefined = obj.get("snapshot");
    if (snapshot === undefined || snapshot.asObject() === undefined) {
      return null;
    }
    const msg: JsonObject = makeBridgeMessage("aap.snapshot");
    msg.set("device_id", JsonValue.fromString(deviceId));
    msg.set("session_id", JsonValue.fromString(sessionId));
    msg.set("snapshot", snapshot);
    return JsonValue.fromObject(msg);
  }
  const msg: JsonObject = makeBridgeMessage("aap.event");
  msg.set("device_id", JsonValue.fromString(deviceId));
  msg.set("session_id", JsonValue.fromString(sessionId));
  msg.set("event", rawWatchEvent);
  return JsonValue.fromObject(msg);
}

/**
 * Builds a wire-faithful AAP v1 `WatchEvent` (`{ type: "snapshot", snapshot: ... }`) sample for
 * local preview mode and cross-stack bridge verification so preview and real tunnels exercise the
 * exact same `mapAapWatchEventToBridgeMessage` unwrapping path.
 */
export function buildPreviewAapWatchSnapshotEvent(
  sessionId: string,
  title: string = "HarmonyOS ArkTS SDK 与 Noise_IK 隧道联调",
  agentId: string = "claude-code",
  cwd: string = "~/code/github/Agents-Anywhere",
  epoch: string = "ep_harmony_preview",
): JsonValue {
  const agentTitle: string =
    agentId === "codex" ? "Codex" : (agentId === "antigravity" ? "Antigravity" : "Claude Code");
  const replyMarkdown: string =
    "已完成 **HarmonyOS 7（API 26）** 端到端对齐：\n\n" +
    "- **`aa.native/3` 协议完整打通**：`chrome.theme`、`chrome.route`、`aap.snapshot` 与 `rpc.unary` 字段已与 `web-v3/out-mobile` 严格一致。\n" +
    "- **Noise_IK + SAS 8 位配对**：使用原生 `@ohos.security.cryptoFramework` X25519 + ChaCha20-Poly1305 与 BLAKE2s 完成真加密通信。\n" +
    "- **液态玻璃输入框**：独立 `48vp` 圆形 `[+]` 菜单与单行胶囊可在聚焦时平滑形变为双行卡片，支持模型、思考深度滑条与权限模式切换。\n\n" +
    "```ts\n" +
    "window.aa.receive({\n" +
    "  v: 3,\n" +
    "  type: \"chrome.theme\",\n" +
    "  scheme: \"light\",\n" +
    "  insets: { top: 100, bottom: 90, left: 0, right: 0 }\n" +
    "});\n" +
    "```";
  const raw: string =
    "{" +
    "\"type\":\"snapshot\"," +
    "\"snapshot\":{" +
    "\"session\":{" +
    "\"id\":" + JSON.stringify(sessionId) + "," +
    "\"agent\":{\"id\":" + JSON.stringify(agentId) + ",\"title\":" + JSON.stringify(agentTitle) + "}," +
    "\"title\":" + JSON.stringify(title) + "," +
    "\"cwd\":" + JSON.stringify(cwd) + "," +
    "\"branch\":\"feat/hm/harmony-v3\"," +
    "\"status\":\"idle\"," +
    "\"created_at\":\"2026-12-18T12:00:00Z\"," +
    "\"updated_at\":\"2026-12-18T13:20:00Z\"," +
    "\"turn_count\":1," +
    "\"capabilities\":{" +
    "\"send\":{\"supported\":true,\"available\":true}," +
    "\"steer\":{\"supported\":true,\"available\":true}," +
    "\"queue\":{\"supported\":true,\"available\":true}," +
    "\"interrupt\":{\"supported\":true,\"available\":true}," +
    "\"rename\":{\"supported\":true,\"available\":true}," +
    "\"delete\":{\"supported\":true,\"available\":true}," +
    "\"fork\":{\"supported\":false,\"available\":false}," +
    "\"rewind\":{\"supported\":false,\"available\":false}," +
    "\"compact\":{\"supported\":true,\"available\":true}," +
    "\"compact_instructions\":{\"supported\":false,\"available\":false}," +
    "\"set_selections\":{\"supported\":true,\"available\":true}," +
    "\"run_command\":{\"supported\":true,\"available\":true}," +
    "\"input_image\":{\"supported\":true,\"available\":true}," +
    "\"input_file\":{\"supported\":true,\"available\":true}," +
    "\"input_audio\":{\"supported\":false,\"available\":false}" +
    "}," +
    "\"selections\":[]," +
    "\"commands\":[]," +
    "\"actions\":[]," +
    "\"ext\":{\"aa/pinned\":true}" +
    "}," +
    "\"load\":{\"state\":\"ready\"}," +
    "\"epoch\":" + JSON.stringify(epoch) + "," +
    "\"has_more\":false," +
    "\"queued\":[]," +
    "\"interactions\":[]," +
    "\"slots\":[]," +
    "\"turns\":[{" +
    "\"id\":\"turn_hm_1\"," +
    "\"seq\":1," +
    "\"status\":\"completed\"," +
    "\"started_at\":\"2026-12-18T13:18:00Z\"," +
    "\"ended_at\":\"2026-12-18T13:19:42Z\"," +
    "\"items\":[" +
    "{\"id\":\"item_user_1\",\"seq\":1,\"type\":\"user\",\"parts\":[{\"type\":\"text\",\"text\":\"请帮我把 HarmonyOS 7 的 `aa.native/3` 双向桥接、Noise_IK 加密隧道和液态玻璃输入框全部对齐到 iOS 规格。\"}]}," +
    "{\"id\":\"item_think_1\",\"seq\":2,\"type\":\"thinking\",\"text\":\"正在核对 web-v3/lib/mobile-embed/protocol.ts 中的 chrome.theme、chrome.route、aap.snapshot 契约字段，以及 iOS ChatComposer Plan B 的液态玻璃形变尺寸。\"}," +
    "{\"id\":\"item_tool_1\",\"seq\":3,\"type\":\"tool\",\"kind\":\"edit\",\"title\":\"Edit harmony-v3/entry/src/main/ets/web/EmbeddedWebHost.ets\",\"status\":\"completed\",\"input\":{\"path\":\"harmony-v3/entry/src/main/ets/web/EmbeddedWebHost.ets\"},\"output\":\"Aligned chrome.theme (scheme + insets), flat chrome.route, and aap.snapshot with aa.native/3.\"}," +
    "{\"id\":\"item_msg_1\",\"seq\":4,\"type\":\"message\",\"parts\":[{\"type\":\"text\",\"text\":" + JSON.stringify(replyMarkdown) + "}]}" +
    "]" +
    "}]" +
    "}" +
    "}";
  return JsonValue.parse(raw);
}
