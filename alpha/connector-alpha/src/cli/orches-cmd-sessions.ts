/**
 * Orches CLI `sessions` domain subcommands (`list`/`ls`, `read`, `wait`, `create`, `send`, `stop`, `approve`).
 */

import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";

import { EXIT_OK } from "../common/caller.js";
import {
  allVals,
  asRecord,
  formatSessionTarget,
  lastVal,
  OrchesUsageError,
  parseIntFlag,
  readAllStdin,
  resolveIdempotencyKeyFlags,
  stripTrailingNewlines,
  withRetryKeyHint,
  type ParsedOrchesArgs,
} from "./orches-args.js";
import {
  EXIT_ORCHES_TIMEOUT,
  OrchesMcpClient,
  recordOrchesLastSession,
  recordOrchesSessionList,
  type SessionCacheUpsert,
} from "./orches-client.js";
import {
  formatSessions,
  formatSessionTranscript,
  paint,
  sessionNavLink,
  suggestCommand,
  type FormatStyle,
} from "./orches-format.js";
import {
  SmartResolver,
  waitForSessionBounded,
  type ResolvedSessionTarget,
} from "./orches-resolver.js";

export interface OrchesCommandContext {
  parsed: ParsedOrchesArgs;
  rest: readonly string[];
  client: OrchesMcpClient;
  resolver: SmartResolver;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  stdin: Readable;
  stdout: Pick<Writable, "write">;
  stderr: Pick<Writable, "write">;
  isTTY: boolean;
  isJson: boolean;
  isRaw: boolean;
  style: FormatStyle;
  emitJson: (payload: { mode?: string; tool?: string; data: unknown }) => void;
}

export async function handleSessionsCommand(ctx: OrchesCommandContext): Promise<number> {
  const { parsed, rest, client, resolver, dataDir, stdin, stdout, stderr, isTTY, isJson, style, emitJson } = ctx;
  const sub = rest[0] ?? "list";

  const enrichAndRecord = (
    payload: unknown,
    target: ResolvedSessionTarget,
  ): ResolvedSessionTarget => {
    const rec = asRecord(payload);
    const sess = asRecord(rec.session);
    const sessionId = target.sessionId || String(sess.id ?? rec.session_id ?? "");
    const deviceId = target.deviceId || String(sess.device_id ?? rec.device_id ?? "");
    const deviceName =
      target.deviceName ||
      (typeof sess.device_name === "string" && sess.device_name) ||
      (typeof rec.device_name === "string" && rec.device_name) ||
      resolver.lookupDeviceName(deviceId);
    const title =
      (typeof sess.title === "string" && sess.title.trim()) || target.title || "";
    const agent =
      (typeof sess.agent === "string" && sess.agent.trim()) ||
      (typeof asRecord(sess.agent).id === "string" ? String(asRecord(sess.agent).id) : "") ||
      target.agent ||
      "";
    const saved =
      sessionId && deviceId
        ? recordOrchesLastSession(dataDir, {
            sessionId,
            deviceId,
            ...(deviceName ? { deviceName } : {}),
            ...(title ? { title } : {}),
            ...(agent ? { agent } : {}),
          })
        : null;
    const updated: ResolvedSessionTarget = {
      sessionId,
      ...(deviceId ? { deviceId } : {}),
      ...(saved?.device_name || deviceName ? { deviceName: saved?.device_name || deviceName } : {}),
      ...(saved?.title || title ? { title: saved?.title || title } : {}),
      ...(saved?.agent || agent ? { agent: saved?.agent || agent } : {}),
      ...(saved?.handle || target.handle ? { handle: saved?.handle || target.handle } : {}),
    };
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const pObj = payload as Record<string, unknown>;
      if (updated.handle) pObj.handle = updated.handle;
      if (updated.deviceName && !pObj.device_name) pObj.device_name = updated.deviceName;
      if (pObj.session && typeof pObj.session === "object" && !Array.isArray(pObj.session)) {
        const sObj = pObj.session as Record<string, unknown>;
        if (updated.handle) sObj.handle = updated.handle;
        if (updated.deviceName && !sObj.device_name) sObj.device_name = updated.deviceName;
      }
    }
    return updated;
  };

  if (sub === "list" || sub === "ls") {
    const rawDevs = allVals(parsed, "device");
    const resolvedDevs: string[] = [];
    for (const d of rawDevs) {
      const id = await resolver.resolveDevice(d);
      if (id) resolvedDevs.push(id);
    }
    const state = lastVal(parsed, "state");
    if (state !== undefined && !["idle", "running", "waiting", "error"].includes(state)) {
      throw new OrchesUsageError(`Invalid --state "${state}" (expected idle|running|waiting|error)`);
    }
    const args: Record<string, unknown> = {};
    if (resolvedDevs.length > 0) args.device_ids = resolvedDevs;
    if (lastVal(parsed, "agent") !== undefined) args.agent = lastVal(parsed, "agent");
    if (lastVal(parsed, "cwd") !== undefined) args.cwd = lastVal(parsed, "cwd");
    if (lastVal(parsed, "query") !== undefined) args.query = lastVal(parsed, "query");
    if (state !== undefined) args.state = state;
    if (lastVal(parsed, "updated-after") !== undefined) args.updated_after = lastVal(parsed, "updated-after");
    const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 100);
    if (limit !== undefined) args.limit = limit;
    const offset = parseIntFlag(lastVal(parsed, "offset"), "--offset", 0, 100_000);
    if (offset !== undefined) args.offset = offset;

    const res = await client.callTool("list_sessions", args);
    const rec = asRecord(res.data);
    if (Array.isArray(rec.sessions)) {
      const listOffset = typeof rec.offset === "number" ? rec.offset : offset ?? 0;
      const sessionObjs = rec.sessions.filter(
        (item): item is Record<string, unknown> =>
          typeof item === "object" && item !== null && !Array.isArray(item),
      );
      const upserts: SessionCacheUpsert[] = sessionObjs.map((s) => {
        const sid = typeof s.id === "string" ? s.id : "";
        const devId = typeof s.device_id === "string" ? s.device_id : "";
        const devName =
          (typeof s.device_name === "string" && s.device_name) || resolver.lookupDeviceName(devId);
        return {
          sessionId: sid,
          deviceId: devId,
          ...(devName ? { deviceName: devName } : {}),
          ...(typeof s.title === "string" && s.title ? { title: s.title } : {}),
          ...(typeof s.agent === "string" && s.agent ? { agent: s.agent } : {}),
        };
      });
      const handles = recordOrchesSessionList(dataDir, listOffset, upserts);
      sessionObjs.forEach((s, idx) => {
        if (handles[idx]) s.handle = handles[idx];
        if (!s.device_name && upserts[idx]?.deviceName) s.device_name = upserts[idx]!.deviceName;
      });
    }
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatSessions(res.data, style));
    return EXIT_OK;
  }

  if (sub === "read") {
    const target = await resolver.resolveSessionTarget(lastVal(parsed, "device"), rest[1], rest[2], false);
    const role = lastVal(parsed, "role");
    if (role !== undefined && !["all", "user", "assistant"].includes(role)) {
      throw new OrchesUsageError(`Invalid --role "${role}" (expected all|user|assistant)`);
    }
    const args: Record<string, unknown> = {
      ...(target.deviceId ? { device_id: target.deviceId } : {}),
      session_id: target.sessionId,
    };
    const maxTurns = parseIntFlag(lastVal(parsed, "max-turns"), "--max-turns", 1, 50);
    if (maxTurns !== undefined) args.max_turns = maxTurns;
    const beforeTurn = parseIntFlag(lastVal(parsed, "before-turn"), "--before-turn", 1, 1_000_000);
    if (beforeTurn !== undefined) args.before_turn_seq = beforeTurn;
    if (role !== undefined) args.role = role;
    if (parsed.booleans.has("include-thinking")) args.include_thinking = true;
    if (parsed.booleans.has("include-tool-details")) args.include_tool_details = true;
    const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 2000, 120_000);
    if (maxChars !== undefined) args.max_chars = maxChars;

    const res = await client.callTool("read_session", args);
    enrichAndRecord(res.data, target);
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatSessionTranscript(res.data, style));
    return EXIT_OK;
  }

  if (sub === "wait") {
    const target = await resolver.resolveSessionTarget(lastVal(parsed, "device"), rest[1], rest[2], false);
    const timeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 3600) ?? 25;
    const afterTurn = parseIntFlag(lastVal(parsed, "after-turn"), "--after-turn", 0, 1_000_000);
    const maxChars = parseIntFlag(lastVal(parsed, "max-chars"), "--max-chars", 2000, 120_000);
    const waited = await waitForSessionBounded({
      client,
      ...(target.deviceId ? { deviceId: target.deviceId } : {}),
      sessionId: target.sessionId,
      totalTimeoutSeconds: timeoutSec,
      ...(afterTurn !== undefined ? { afterTurnSeq: afterTurn } : {}),
      includeThinking: parsed.booleans.has("include-thinking"),
      includeToolDetails: parsed.booleans.has("include-tool-details"),
      ...(maxChars !== undefined ? { maxChars } : {}),
      stderr,
      showProgress: isTTY && !isJson,
    });
    enrichAndRecord(waited.data, target);
    if (isJson) emitJson({ mode: waited.mode, tool: "wait_session", data: waited.data });
    else stdout.write(formatSessionTranscript(waited.data, style));
    return waited.data.timed_out === true && !waited.data.settled ? EXIT_ORCHES_TIMEOUT : EXIT_OK;
  }

  if (sub === "create") {
    const devFlag = lastVal(parsed, "device");
    const agentFlag = lastVal(parsed, "agent");
    let deviceArg: string | undefined = devFlag;
    let agentArg: string | undefined = agentFlag;
    if (!deviceArg && !agentArg) {
      if (rest.length >= 3) {
        deviceArg = rest[1];
        agentArg = rest[2];
      } else if (rest.length === 2) {
        // Ergonomic 1-arg form when default device is set or local mode: `orches sessions create codex`
        agentArg = rest[1];
      }
    } else if (deviceArg && !agentArg) {
      agentArg = rest[1];
    } else if (!deviceArg && agentArg) {
      deviceArg = rest[1];
    }
    if (!agentArg) {
      throw new OrchesUsageError("sessions create requires [device] <agent>");
    }
    // Validate all CLI flags before resolving devices or dispatching side-effecting RPCs.
    const waitTimeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 3600) ?? 60;
    const selections: Record<string, unknown> = {};
    const model = lastVal(parsed, "model");
    if (model !== undefined) selections.model = model;
    const modeVal = lastVal(parsed, "mode");
    if (modeVal !== undefined) selections.mode = modeVal;
    for (const kv of allVals(parsed, "selection")) {
      const eq = kv.indexOf("=");
      if (eq <= 0) throw new OrchesUsageError(`Invalid --selection "${kv}" (expected key=value)`);
      selections[kv.slice(0, eq)] = kv.slice(eq + 1);
    }

    const idemKey = resolveIdempotencyKeyFlags(parsed, "req_");
    const deviceId = await resolver.resolveDevice(deviceArg);

    let prompt = lastVal(parsed, "prompt");
    const promptFile = lastVal(parsed, "prompt-file");
    if (promptFile) {
      prompt = stripTrailingNewlines(readFileSync(promptFile, "utf8"));
    } else if (prompt === "-" || parsed.booleans.has("stdin")) {
      prompt = stripTrailingNewlines(await readAllStdin(stdin));
    }

    const args: Record<string, unknown> = {
      ...(deviceId ? { device_id: deviceId } : {}),
      agent: agentArg,
      idempotency_key: idemKey,
      ...(lastVal(parsed, "cwd") !== undefined ? { cwd: lastVal(parsed, "cwd") } : {}),
      ...(lastVal(parsed, "title") !== undefined ? { title: lastVal(parsed, "title") } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(Object.keys(selections).length > 0 ? { selections } : {}),
    };

    let created;
    try {
      created = await client.callTool("create_session", args);
    } catch (err) {
      throw withRetryKeyHint(err, "idempotency-key", idemKey);
    }
    const createdObj = asRecord(created.data);
    const createdSessionId = String(createdObj.session_id ?? asRecord(createdObj.session).id ?? "");
    const createdDeviceId = String(createdObj.device_id ?? deviceId ?? "");
    const deduplicated = createdObj.deduplicated === true;
    const returnedKey =
      typeof createdObj.idempotency_key === "string" && createdObj.idempotency_key
        ? createdObj.idempotency_key
        : idemKey;
    if (!createdObj.idempotency_key && created.data && typeof created.data === "object" && !Array.isArray(created.data)) {
      (created.data as Record<string, unknown>).idempotency_key = returnedKey;
    }
    const target = enrichAndRecord(created.data, {
      sessionId: createdSessionId,
      ...(createdDeviceId ? { deviceId: createdDeviceId } : {}),
      ...(lastVal(parsed, "title") ? { title: lastVal(parsed, "title") } : {}),
      agent: agentArg,
    });
    const cmdRef = target.handle || createdSessionId;

    if (parsed.booleans.has("wait") && prompt !== undefined && createdSessionId) {
      const timeoutSec = waitTimeoutSec;
      if (!isJson) {
        const verb = deduplicated ? "Reused existing" : "Created";
        stdout.write(
          `${verb} ${agentArg} ${formatSessionTarget(target, style)} (idempotency_key: ${returnedKey}).\n`,
        );
      }
      const waited = await waitForSessionBounded({
        client,
        ...(createdDeviceId ? { deviceId: createdDeviceId } : {}),
        sessionId: createdSessionId,
        totalTimeoutSeconds: timeoutSec,
        afterTurnSeq: 0,
        includeThinking: parsed.booleans.has("include-thinking"),
        includeToolDetails: parsed.booleans.has("include-tool-details"),
        stderr,
        showProgress: isTTY && !isJson,
      });
      enrichAndRecord(waited.data, target);
      if (isJson) {
        emitJson({
          mode: waited.mode,
          tool: "create_session",
          data: {
            ...createdObj,
            idempotency_key: returnedKey,
            ...(target.handle ? { handle: target.handle } : {}),
            wait_result: waited.data,
          },
        });
      } else {
        stdout.write(formatSessionTranscript(waited.data, style));
      }
      return waited.data.timed_out === true && !waited.data.settled ? EXIT_ORCHES_TIMEOUT : EXIT_OK;
    }

    if (isJson) emitJson({ mode: created.mode, tool: created.tool, data: created.data });
    else {
      if (deduplicated) {
        stdout.write(
          `Reused existing ${agentArg} ${formatSessionTarget(target, style)} (deduplicated, idempotency_key: ${returnedKey}).\n`,
        );
      } else {
        stdout.write(
          `Created ${agentArg} ${formatSessionTarget(target, style)} (idempotency_key: ${returnedKey}).\n`,
        );
      }
      const createdLink = sessionNavLink(target.deviceId ?? "", target.sessionId ?? "");
      if (createdLink) stdout.write(`Link: ${createdLink}\n`);
      if (prompt) {
        stdout.write(`Prompt dispatched. Next: 'orches sessions wait ${cmdRef}' or 'orches sessions read ${cmdRef}'.\n`);
      } else {
        stdout.write(`Next: 'orches sessions send ${cmdRef} "<message>" --wait'.\n`);
      }
    }
    return EXIT_OK;
  }

  if (sub === "send") {
    const devFlag = lastVal(parsed, "device");
    const textFlag = lastVal(parsed, "text");
    const fromFile = lastVal(parsed, "from");
    let useStdin = parsed.booleans.has("stdin");

    const delivery = lastVal(parsed, "delivery");
    if (delivery !== undefined && !["auto", "steer", "queue"].includes(delivery)) {
      throw new OrchesUsageError(`Invalid --delivery "${delivery}" (expected auto|steer|queue)`);
    }
    // Validate all numeric CLI flags before resolving targets or dispatching send_message.
    const waitTimeoutSec = parseIntFlag(lastVal(parsed, "timeout"), "--timeout", 1, 3600) ?? 60;
    let afterTurnSeq = parseIntFlag(lastVal(parsed, "after-turn"), "--after-turn", 0, 1_000_000);
    const clientMsgId = resolveIdempotencyKeyFlags(parsed, "msg_");

    const sendPos = rest.slice(1);
    let text: string | undefined = textFlag;
    if (fromFile) {
      text = stripTrailingNewlines(readFileSync(fromFile, "utf8"));
    }

    let devArg: string | undefined;
    let sessionRef: string | undefined;
    let trailing: string[] = [];

    if (text !== undefined || useStdin) {
      if (devFlag) {
        devArg = devFlag;
        if (sendPos.length === 1 && sendPos[0] === "-" && text === undefined) {
          useStdin = true;
        } else if (sendPos.length >= 1) {
          sessionRef = sendPos[0];
          if (sendPos.length >= 2 && sendPos[1] === "-" && text === undefined) useStdin = true;
        }
      } else if (sendPos.length === 0) {
        // Implicit last session
      } else if (sendPos.length === 1) {
        if (sendPos[0] === "-" && text === undefined) useStdin = true;
        else sessionRef = sendPos[0];
      } else if (sendPos.length === 2) {
        if (sendPos[1] === "-" && text === undefined) {
          sessionRef = sendPos[0];
          useStdin = true;
        } else {
          devArg = sendPos[0];
          sessionRef = sendPos[1];
        }
      } else {
        devArg = sendPos[0];
        sessionRef = sendPos[1];
        if (sendPos[2] === "-" && text === undefined) useStdin = true;
      }
    } else if (sendPos.length === 0) {
      throw new OrchesUsageError(
        "Missing message text.",
        "Pass text as an argument, '--text \"...\"', or pipe via '--stdin' / '-' (e.g. `orches sessions send s1 - <<'EOF'`).",
      );
    } else if (sendPos.length === 1) {
      if (sendPos[0] === "-") {
        devArg = devFlag;
        useStdin = true;
      } else if (resolver.isLikelySessionRef(sendPos[0]!)) {
        throw new OrchesUsageError(
          `Missing message text for session "${sendPos[0]}".`,
          `Pass the message after ${sendPos[0]}, use '--text "..."', or pipe via '--stdin' / '-'.`,
        );
      } else {
        devArg = devFlag;
        text = sendPos[0];
      }
    } else if (devFlag) {
      devArg = devFlag;
      sessionRef = sendPos[0];
      trailing = sendPos.slice(1);
    } else if (sendPos.length === 2) {
      sessionRef = sendPos[0];
      trailing = sendPos.slice(1);
    } else {
      const matchedDev = await resolver.tryMatchKnownDevice(sendPos[0]!);
      if (matchedDev) {
        devArg = sendPos[0];
        sessionRef = sendPos[1];
        trailing = sendPos.slice(2);
      } else {
        sessionRef = sendPos[0];
        trailing = sendPos.slice(1);
      }
    }

    if (text === undefined) {
      if (useStdin || (trailing.length === 1 && trailing[0] === "-")) {
        text = stripTrailingNewlines(await readAllStdin(stdin));
      } else if (trailing.length > 0) {
        text = trailing.join(" ");
      }
    }
    if (!text || text.trim() === "") {
      throw new OrchesUsageError("Message text cannot be empty");
    }

    let target = await resolver.resolveSessionTarget(devArg, sessionRef, undefined, true);

    // When --wait is enabled, capture current turn seq before sending so wait_session waits for the NEW turn.
    if (parsed.booleans.has("wait") && afterTurnSeq === undefined) {
      try {
        const before = await client.callTool("read_session", {
          ...(target.deviceId ? { device_id: target.deviceId } : {}),
          session_id: target.sessionId,
          max_turns: 1,
        });
        const turns = Array.isArray(asRecord(before.data).turns)
          ? (asRecord(before.data).turns as unknown[]).map(asRecord)
          : [];
        const lastSeq = turns.length > 0 ? Number(turns[turns.length - 1]!.seq) : 0;
        afterTurnSeq = Number.isFinite(lastSeq) ? lastSeq : 0;
      } catch {
        afterTurnSeq = 0;
      }
    }

    let sent;
    try {
      sent = await client.callTool("send_message", {
        ...(target.deviceId ? { device_id: target.deviceId } : {}),
        session_id: target.sessionId,
        text,
        client_msg_id: clientMsgId,
        ...(delivery ? { delivery } : {}),
      });
    } catch (err) {
      const retryRef = target.handle || target.sessionId;
      throw withRetryKeyHint(
        err,
        "client-msg-id",
        clientMsgId,
        `If delivery is uncertain, inspect with 'orches sessions read ${retryRef}' or`,
      );
    }

    target = enrichAndRecord(sent.data, target);
    const sentObj = asRecord(sent.data);
    const deduplicated = sentObj.deduplicated === true;
    const returnedKey =
      typeof sentObj.client_msg_id === "string" && sentObj.client_msg_id
        ? sentObj.client_msg_id
        : clientMsgId;
    if (!sentObj.client_msg_id && sent.data && typeof sent.data === "object" && !Array.isArray(sent.data)) {
      (sent.data as Record<string, unknown>).client_msg_id = returnedKey;
    }
    const cmdRef = target.handle || target.sessionId;

    if (parsed.booleans.has("wait")) {
      const timeoutSec = waitTimeoutSec;
      if (!isJson) {
        stdout.write(
          deduplicated
            ? `Message already delivered (deduplicated) to ${formatSessionTarget(target, style)} (client_msg_id: ${returnedKey}).\n`
            : `Sent message to ${formatSessionTarget(target, style)} (client_msg_id: ${returnedKey}).\n`,
        );
      }
      const waited = await waitForSessionBounded({
        client,
        ...(target.deviceId ? { deviceId: target.deviceId } : {}),
        sessionId: target.sessionId,
        totalTimeoutSeconds: timeoutSec,
        ...(afterTurnSeq !== undefined ? { afterTurnSeq } : {}),
        includeThinking: parsed.booleans.has("include-thinking"),
        includeToolDetails: parsed.booleans.has("include-tool-details"),
        stderr,
        showProgress: isTTY && !isJson,
      });
      enrichAndRecord(waited.data, target);
      if (isJson) {
        emitJson({
          mode: waited.mode,
          tool: "send_message",
          data: {
            send_result: sent.data,
            wait_result: waited.data,
            client_msg_id: returnedKey,
            ...(deduplicated ? { deduplicated: true } : {}),
          },
        });
      } else {
        stdout.write(formatSessionTranscript(waited.data, style));
      }
      return waited.data.timed_out === true && !waited.data.settled ? EXIT_ORCHES_TIMEOUT : EXIT_OK;
    }

    if (isJson) emitJson({ mode: sent.mode, tool: sent.tool, data: sent.data });
    else {
      const sentLink = sessionNavLink(target.deviceId ?? "", target.sessionId ?? "");
      stdout.write(
        (deduplicated
          ? `Message already delivered (deduplicated) to ${formatSessionTarget(target, style)} (client_msg_id: ${returnedKey}).\n`
          : `Sent message to ${formatSessionTarget(target, style)} (client_msg_id: ${returnedKey}).\n`) +
          (sentLink ? `Link: ${sentLink}\n` : "") +
          `Next: 'orches sessions wait ${cmdRef}' or 'orches sessions read ${cmdRef}'.\n`,
      );
    }
    return EXIT_OK;
  }

  if (sub === "stop") {
    let target = await resolver.resolveSessionTarget(lastVal(parsed, "device"), rest[1], rest[2], true);
    const res = await client.callTool("stop_session", {
      ...(target.deviceId ? { device_id: target.deviceId } : {}),
      session_id: target.sessionId,
    });
    target = enrichAndRecord(res.data, target);
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(`Interrupted running turn on ${formatSessionTarget(target, style)}.\n`);
    return EXIT_OK;
  }

  if (sub === "approve") {
    const devFlag = lastVal(parsed, "device");
    let target: ResolvedSessionTarget;
    let approvalId: string | undefined;
    if (devFlag) {
      if (rest.length >= 3) {
        target = await resolver.resolveSessionTarget(devFlag, rest[1], undefined, true);
        approvalId = rest[2];
      } else {
        target = await resolver.resolveSessionTarget(devFlag, undefined, undefined, true);
        approvalId = rest[1];
      }
    } else if (rest.length >= 4) {
      target = await resolver.resolveSessionTarget(undefined, rest[1], rest[2], true);
      approvalId = rest[3];
    } else if (rest.length === 3) {
      target = await resolver.resolveSessionTarget(undefined, rest[1], undefined, true);
      approvalId = rest[2];
    } else if (rest.length === 2) {
      target = await resolver.resolveSessionTarget(undefined, undefined, undefined, true);
      approvalId = rest[1];
    } else {
      throw new OrchesUsageError("sessions approve requires [device] [session] <approval_id> --action <id>");
    }
    if (!approvalId) {
      throw new OrchesUsageError("sessions approve requires [device] [session] <approval_id> --action <id>");
    }
    const actionId = lastVal(parsed, "action");
    const decision = lastVal(parsed, "decision");
    if (!actionId && !decision) {
      throw new OrchesUsageError("sessions approve requires --action <action_id> (or --decision <id>)");
    }
    let answersObj: Record<string, unknown> | undefined;
    const answersRaw = lastVal(parsed, "answers");
    if (answersRaw !== undefined) {
      try {
        const parsedAns = JSON.parse(answersRaw) as unknown;
        if (!parsedAns || typeof parsedAns !== "object" || Array.isArray(parsedAns)) {
          throw new Error("must be a JSON object");
        }
        answersObj = parsedAns as Record<string, unknown>;
      } catch (err) {
        throw new OrchesUsageError(`Invalid --answers JSON: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const res = await client.callTool("answer_approval", {
      ...(target.deviceId ? { device_id: target.deviceId } : {}),
      session_id: target.sessionId,
      approval_id: approvalId,
      ...(actionId ? { action_id: actionId } : {}),
      ...(decision ? { decision } : {}),
      ...(answersObj ? { answers: answersObj } : {}),
      ...(lastVal(parsed, "reason") !== undefined ? { reason: lastVal(parsed, "reason") } : {}),
    });
    target = enrichAndRecord(res.data, target);
    const cmdRef = target.handle || target.sessionId;
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else {
      stdout.write(
        `Submitted approval ${paint.bold(approvalId, style)} (action: ${actionId ?? decision}) on ${formatSessionTarget(target, style)}.\nNext: 'orches sessions wait ${cmdRef}' to monitor progress.\n`,
      );
    }
    return EXIT_OK;
  }

  const sug = suggestCommand(sub, ["list", "ls", "read", "wait", "create", "send", "stop", "approve"]);
  throw new OrchesUsageError(
    `Unknown sessions subcommand: ${sub}`,
    sug ? `Did you mean 'orches sessions ${sug}'?` : "Run 'orches sessions --help'.",
  );
}
