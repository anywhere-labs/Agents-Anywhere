/**
 * Orches CLI `group` (`groups`) domain subcommands backed by Cloud MCP `aa.chat.v1` tools:
 * - `orches group ls [--archived] [--json]` -> `list_groups`
 * - `orches group status [group] [--json]` -> `get_group_status`
 * - `orches group members [group] [--json]` -> `list_group_members`
 * - `orches group read [group] [--after-seq N] [--before-seq N] [-n LIMIT] [--json]` -> `read_group_messages`
 * - `orches group catchup [group] --as H` -> `catchup_group`
 * - `orches group reply <delivery_id> -` -> `post_group_message`
 * - `orches group post [group] [text | -] [--text T | --stdin | --prompt-file F] [--as H] [--delivery auto|queue|defer|interrupt] [--reply-to-seq N] [--client-msg-id K] [--json]` -> `post_group_message`
 */

import { readFileSync } from "node:fs";

import { EXIT_OK } from "../common/caller.js";
import {
  asRecord,
  GROUP_HANDLE_RE,
  allVals,
  lastVal,
  OrchesUsageError,
  parseIntFlag,
  readAllStdin,
  resolveIdempotencyKeyFlags,
  ROOM_ID_RE,
  stripTrailingNewlines,
  withRetryKeyHint,
} from "./orches-args.js";
import { artifactArgs, describeArtifact } from "./orches-artifacts.js";
import { OrchesClientError } from "./orches-client.js";
import {
  listFreshCachedGroups,
  lookupGroupByHandle,
  lookupLastGroup,
  recordOrchesLastGroup,
  upsertOrchesGroupsCache,
  type CachedGroupEntry,
  type GroupCacheUpsert,
} from "./orches-group-cache.js";
import type { OrchesCommandContext } from "./orches-cmd-sessions.js";
import {
  formatShortTime,
  formatTable,
  groupNavLink,
  paint,
  suggestCommand,
  type FormatStyle,
} from "./orches-format.js";

export const CLOUD_ONLY_GROUP_MCP_TOOLS: ReadonlySet<string> = new Set([
  "list_groups",
  "get_group_status",
  "read_group_messages",
  "catchup_group",
  "list_group_members",
  "post_group_message",
  "publish_group_artifact",
  "list_group_artifacts",
]);

interface ResolvedGroupTarget {
  roomId: string;
  title?: string;
  handle?: string;
}

function formatGroupTargetLabel(target: ResolvedGroupTarget, style: FormatStyle): string {
  const idPart = target.handle
    ? `${paint.cyan(target.handle, style)} · ${target.roomId}`
    : paint.cyan(target.roomId, style);
  const title = target.title?.trim();
  if (title && title !== target.roomId) {
    const clipped = title.length > 60 ? `${title.slice(0, 59)}…` : title;
    return `"${clipped}" (${idPart})`;
  }
  return `group ${idPart}`;
}

function matchGroupsByRef(
  ref: string,
  groups: readonly CachedGroupEntry[],
): CachedGroupEntry[] {
  const lower = ref.toLowerCase();
  const exactId = groups.filter((g) => g.room_id === ref);
  if (exactId.length > 0) return exactId;

  if (GROUP_HANDLE_RE.test(ref)) {
    const byHandle = groups.filter((g) => g.handle?.toLowerCase() === lower);
    if (byHandle.length > 0) return byHandle;
  }

  if (!/\s/u.test(ref) && ref.length >= 4) {
    const byPrefix = groups.filter((g) => g.room_id.toLowerCase().startsWith(lower));
    if (byPrefix.length > 0) return byPrefix;
  }

  const exactTitle = groups.filter((g) => g.title && g.title.toLowerCase() === lower);
  if (exactTitle.length > 0) return exactTitle;

  const subTitle = groups.filter((g) => g.title && g.title.toLowerCase().includes(lower));
  if (subTitle.length > 0) return subTitle;

  return [];
}

function isLikelyGroupRef(dataDir: string, token: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (GROUP_HANDLE_RE.test(trimmed) || ROOM_ID_RE.test(trimmed)) return true;
  const cached = listFreshCachedGroups(dataDir);
  const lower = trimmed.toLowerCase();
  return cached.some(
    (g) =>
      g.room_id === trimmed ||
      (trimmed.length >= 6 && !/\s/u.test(trimmed) && g.room_id.toLowerCase().startsWith(lower)) ||
      (g.title !== undefined && g.title.toLowerCase() === lower),
  );
}

async function fetchAndCacheLiveGroups(
  ctx: OrchesCommandContext,
  includeArchived = false,
): Promise<{ raw: unknown; mode: "cloud" | "local" | "direct"; entries: CachedGroupEntry[] }> {
  const res = await ctx.client.callTool(
    "list_groups",
    includeArchived ? { include_archived: true } : {},
  );
  const rec = asRecord(res.data);
  const rooms = Array.isArray(rec.rooms) ? rec.rooms : [];
  const upserts: GroupCacheUpsert[] = [];
  const roomObjs: Record<string, unknown>[] = [];
  for (const item of rooms) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const summaryObj = item as Record<string, unknown>;
    const roomObj = asRecord(summaryObj.room);
    const roomId = typeof roomObj.id === "string" ? roomObj.id : "";
    if (!roomId) continue;
    const title = typeof roomObj.title === "string" ? roomObj.title : "";
    upserts.push({ roomId, ...(title ? { title } : {}) });
    roomObjs.push(summaryObj);
  }
  const handles = upsertOrchesGroupsCache(ctx.dataDir, upserts);
  const now = Date.now();
  const entries: CachedGroupEntry[] = upserts.map((u, idx) => {
    const h = handles[idx];
    if (h) roomObjs[idx]!.handle = h;
    return {
      room_id: u.roomId,
      ...(u.title ? { title: u.title } : {}),
      ...(h ? { handle: h } : {}),
      updated_at_ms: now,
    };
  });
  return { raw: res.data, mode: res.mode, entries };
}

async function resolveGroupTarget(
  ctx: OrchesCommandContext,
  command: string, rawRef: string | undefined,
): Promise<ResolvedGroupTarget> {
  const ref = rawRef?.trim() ?? "";

  if (!ref) {
    const fromEnv = ctx.env.AA_GROUP_ID?.trim();
    if (fromEnv) {
      const cached = listFreshCachedGroups(ctx.dataDir).find((g) => g.room_id === fromEnv);
      return {
        roomId: fromEnv,
        ...(cached?.title ? { title: cached.title } : {}),
        ...(cached?.handle ? { handle: cached.handle } : {}),
      };
    }
    const last = lookupLastGroup(ctx.dataDir);
    if (last) {
      return {
        roomId: last.room_id,
        ...(last.title ? { title: last.title } : {}),
        ...(last.handle ? { handle: last.handle } : {}),
      };
    }
    throw new OrchesUsageError(
      "No group specified and no recent group cached.",
      `Run '${command} group ls', pass a group handle/ID (e.g. g1 or rm_...), or set AA_GROUP_ID.`,
    );
  }

  if (GROUP_HANDLE_RE.test(ref)) {
    const hit = lookupGroupByHandle(ctx.dataDir, ref);
    if (hit) {
      return {
        roomId: hit.room_id,
        ...(hit.title ? { title: hit.title } : {}),
        ...(hit.handle ? { handle: hit.handle } : {}),
      };
    }
    throw new OrchesUsageError(
      `Unknown or expired group handle "${ref}".`,
      `Run '${command} group ls' to refresh group handles.`,
      "group_handle_not_found",
    );
  }

  if (ROOM_ID_RE.test(ref)) {
    const cached = listFreshCachedGroups(ctx.dataDir).find((g) => g.room_id === ref);
    return {
      roomId: ref,
      ...(cached?.title ? { title: cached.title } : {}),
      ...(cached?.handle ? { handle: cached.handle } : {}),
    };
  }

  const cachedMatches = matchGroupsByRef(ref, listFreshCachedGroups(ctx.dataDir));
  if (cachedMatches.length === 1) {
    const hit = cachedMatches[0]!;
    return {
      roomId: hit.room_id,
      ...(hit.title ? { title: hit.title } : {}),
      ...(hit.handle ? { handle: hit.handle } : {}),
    };
  }

  const live = await fetchAndCacheLiveGroups(ctx, false);
  const liveMatches = matchGroupsByRef(ref, live.entries);
  if (liveMatches.length === 1) {
    const hit = liveMatches[0]!;
    return {
      roomId: hit.room_id,
      ...(hit.title ? { title: hit.title } : {}),
      ...(hit.handle ? { handle: hit.handle } : {}),
    };
  }
  if (liveMatches.length > 1) {
    const lines = liveMatches.slice(0, 8).map((m) => {
      const h = m.handle ? `[${m.handle}] ` : "";
      return `  ${h}"${m.title || "(untitled)"}" (${m.room_id})`;
    });
    throw new OrchesUsageError(
      `Group "${ref}" is ambiguous and matches ${liveMatches.length} groups:\n${lines.join("\n")}`,
      "Specify an exact short handle (e.g. g1) or full room ID (rm_...).",
      "ambiguous_group",
    );
  }
  throw new OrchesClientError("group_not_found", `No group matches "${ref}".`, {
    hint: `Run '${command} group ls' to see available groups.`,
  });
}

function recordAndEnrichTarget(
  dataDir: string,
  target: ResolvedGroupTarget,
  roomTitle?: string,
): ResolvedGroupTarget {
  const title = roomTitle?.trim() || target.title;
  const saved = recordOrchesLastGroup(dataDir, {
    roomId: target.roomId,
    ...(title ? { title } : {}),
  });
  return {
    roomId: target.roomId,
    ...(saved?.title || title ? { title: saved?.title || title } : {}),
    ...(saved?.handle || target.handle ? { handle: saved?.handle || target.handle } : {}),
  };
}

// ── Formatters ───────────────────────────────────────────────────────────────────────────────────────────────────

function formatGroupsList(command:string,data: unknown, style: FormatStyle): string {
  const rec = asRecord(data);
  const rooms = Array.isArray(rec.rooms) ? rec.rooms.map(asRecord) : [];
  if (rooms.length === 0) {
    return `${paint.dim("No groups found.", style)}\n`;
  }
  const rows = rooms.map((summary) => {
    const room = asRecord(summary.room);
    const orch = asRecord(room.orchestration);
    const roomId = String(room.id ?? "");
    const handle = typeof summary.handle === "string" && summary.handle ? summary.handle : "-";
    const title = String(room.title ?? "(untitled)");
    const members = Number(summary.participant_count ?? 0);
    const activeAgents = Number(summary.active_agent_count ?? 0);
    const pendingIx = Number(summary.pending_interaction_count ?? 0);
    const unread = Number(summary.unread_count ?? 0);
    const paused = orch.paused === true;
    const archived = typeof room.archived_at === "string" && room.archived_at.length > 0;
    const statusParts: string[] = [];
    if (archived) statusParts.push(paint.dim("archived", style));
    else if (paused) statusParts.push(paint.yellow("paused", style));
    else statusParts.push(paint.green("active", style));
    if (activeAgents > 0) statusParts.push(`${activeAgents} running`);
    if (pendingIx > 0) statusParts.push(paint.yellow(`${pendingIx} approval`, style));
    if (unread > 0) statusParts.push(`${unread} unread`);
    const link = groupNavLink(roomId) ?? "";
    return [
      paint.cyan(handle, style),
      paint.bold(title.length > 36 ? `${title.slice(0, 35)}…` : title, style),
      roomId,
      String(members),
      statusParts.join(" · "),
      link,
    ];
  });
  return (
    formatTable(["HANDLE", "TITLE", "ROOM ID", "MEMBERS", "STATUS", "LINK"], rows, style) +
    paint.dim(`Next: '${command} group read g1', '${command} group members g1', or '${command} group post g1 "..."'.\n`, style)
  );
}

function formatGroupStatus(data: unknown, target: ResolvedGroupTarget, style: FormatStyle): string {
  const rec = asRecord(data);
  const room = asRecord(rec.room);
  const orch = asRecord(room.orchestration);
  const participants = Array.isArray(rec.participants) ? rec.participants.map(asRecord) : [];
  const roomId = String(room.id ?? target.roomId);
  const title = String(room.title ?? target.title ?? "(untitled)");
  const leaderId = typeof orch.leader_participant_id === "string" ? orch.leader_participant_id : null;
  const leader = leaderId ? participants.find((p) => String(p.id ?? "") === leaderId) : undefined;
  const leaderText = leader ? `@${String(leader.handle ?? "")} (${String(leader.display_name ?? "")})` : "none";
  const policy = String(orch.busy_delivery_policy ?? "queue");
  const paused = orch.paused === true;
  const pauseReason = typeof orch.pause_reason === "string" && orch.pause_reason ? ` (${orch.pause_reason})` : "";
  const hops = `${String(orch.current_auto_hops ?? 0)}/${String(orch.max_auto_hops ?? 20)}`;
  const link = groupNavLink(roomId);

  const lines: string[] = [
    `${paint.bold(title, style)} (${target.handle ? `${paint.cyan(target.handle, style)} · ` : ""}${roomId})`,
    `Orchestration: leader=${leaderText} · busy=${policy} · state=${paused ? paint.yellow(`paused${pauseReason}`, style) : paint.green("active", style)} · auto_hops=${hops}`,
    ...(link ? [`Link: ${link}`] : []),
    "",
  ];

  if (participants.length > 0) {
    const rows = participants.map((p) => {
      const handle = `@${String(p.handle ?? "")}`;
      const isLeader = leaderId !== null && String(p.id ?? "") === leaderId;
      const kind = String(p.kind ?? "");
      const role = isLeader ? `${String(p.role ?? "member")} ★` : String(p.role ?? "member");
      const name = String(p.display_name ?? "");
      const activity = String(p.activity ?? "idle");
      const subject = asRecord(p.subject);
      const aap = asRecord(subject.aap_session);
      const detail =
        kind === "agent"
          ? `${String(aap.agent_name ?? aap.agent_id ?? "agent")} @ ${String(aap.device_name ?? aap.device_id ?? "-")}`
          : String(asRecord(subject.user).email ?? "");
      return [paint.cyan(handle, style), kind, role, name, activity, detail];
    });
    lines.push(formatTable(["HANDLE", "KIND", "ROLE", "NAME", "ACTIVITY", "DETAILS"], rows, style).trimEnd());
  } else {
    lines.push(paint.dim("No active participants.", style));
  }
  return `${lines.join("\n")}\n`;
}

function formatGroupMembers(data: unknown, target: ResolvedGroupTarget, style: FormatStyle): string {
  const rec = asRecord(data);
  const title = String(rec.title ?? target.title ?? "(untitled)");
  const roomId = String(rec.room_id ?? target.roomId);
  const members = Array.isArray(rec.members) ? rec.members.map(asRecord) : [];
  const header = `${paint.bold(title, style)} (${target.handle ? `${paint.cyan(target.handle, style)} · ` : ""}${roomId}) — ${members.length} member(s)\n`;
  if (members.length === 0) {
    return `${header}${paint.dim("No active members.\n", style)}`;
  }
  const rows = members.map((m) => {
    const handleRaw = `@${String(m.handle ?? "")}${m.is_leader === true ? " ★" : ""}`;
    const kind = String(m.kind ?? "");
    const name = String(m.display_name ?? "");
    const device = typeof m.device_name === "string" && m.device_name
      ? m.device_name
      : typeof m.device_id === "string" && m.device_id
        ? m.device_id
        : "-";
    const agent = typeof m.agent_name === "string" && m.agent_name
      ? m.agent_name
      : typeof m.agent_id === "string" && m.agent_id
        ? m.agent_id
        : "-";
    const cwd = typeof m.cwd === "string" && m.cwd ? m.cwd : "-";
    const activity = String(m.activity ?? "idle");
    return [paint.cyan(handleRaw, style), kind, name, device, agent, cwd, activity];
  });
  return `${header}${formatTable(["HANDLE", "KIND", "NAME", "DEVICE", "AGENT", "CWD", "ACTIVITY"], rows, style)}`;
}

interface GroupMemberSummary {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function appendPartToken(chunks: string[], token: string, ensureSpaceBefore: boolean): void {
  if (!token) return;
  if (ensureSpaceBefore && chunks.length > 0) {
    const prev = chunks[chunks.length - 1] ?? "";
    if (prev.length > 0 && !/\s$/u.test(prev)) {
      chunks.push(" ");
    }
  }
  chunks.push(token);
}

function memberLabel(handle?: string, name?: string): string {
  if (!handle) return name || "";
  const alias = `@${handle}`;
  return name && name !== handle && name !== alias ? `${alias} (${name})` : alias;
}

function renderMessageParts(partsRaw: unknown): string {
  if (!Array.isArray(partsRaw)) return "";
  const chunks: string[] = [];
  for (const part of partsRaw) {
    const p = asRecord(part);
    const type = String(p.type ?? "");
    if (type === "text") {
      const t = typeof p.text === "string" ? p.text : asRecord(p.text).text;
      if (typeof t === "string" && t.length > 0) {
        chunks.push(t);
      }
    } else if (type === "mention") {
      const m = asRecord(p.mention);
      const h = memberLabel(firstNonEmptyString(m.handle), firstNonEmptyString(m.display_name));
      if (h) {
        appendPartToken(chunks, h, true);
      }
    } else if (type === "resource_ref") {
      const r = asRecord(p.resource_ref);
      const refKind = firstNonEmptyString(r.ref_kind) ?? "resource";
      const label = firstNonEmptyString(r.label);
      const refPath = firstNonEmptyString(r.path);
      const devName = firstNonEmptyString(r.device_name, r.device_id);
      const primary =
        refKind === "file"
          ? (refPath ?? label ?? firstNonEmptyString(r.key) ?? "file")
          : (label ?? refPath ?? firstNonEmptyString(r.key) ?? refKind);
      const token = devName ? `[${refKind}: ${primary} @ ${devName}]` : `[${refKind}: ${primary}]`;
      appendPartToken(chunks, token, true);
    } else if (type === "attachment") {
      const a = asRecord(p.attachment);
      const name =
        firstNonEmptyString(a.name, a.drive_uri, a.path, a.filename, a.ref, a.file_id) ??
        "attachment";
      const loc = firstNonEmptyString(a.drive_uri, a.path);
      const token =
        loc && loc !== name ? `[attachment: ${name} (${loc})]` : `[attachment: ${name}]`;
      appendPartToken(chunks, token, true);
    }
  }
  return chunks.join("");
}

function extractMembersById(data: unknown): {
  membersById: Map<string, GroupMemberSummary>;
  title?: string;
} {
  const rec = asRecord(data);
  const membersRaw = Array.isArray(rec.members) ? rec.members : [];
  const membersById = new Map<string, GroupMemberSummary>();
  for (const item of membersRaw) {
    const m = asRecord(item);
    const id = firstNonEmptyString(m.id);
    if (!id) continue;
    membersById.set(id, {
      id,
      handle: firstNonEmptyString(m.handle) ?? "",
      displayName: firstNonEmptyString(m.display_name) ?? "",
    });
  }
  const title = firstNonEmptyString(rec.title);
  return { membersById, ...(title ? { title } : {}) };
}

function formatMessageSender(
  msg: Record<string, unknown>,
  membersById: ReadonlyMap<string, GroupMemberSummary>,
): string {
  const pid = firstNonEmptyString(msg.sender_participant_id);
  const senderKind = firstNonEmptyString(msg.sender_kind);
  const member = pid ? membersById.get(pid) : undefined;
  const legacy = asRecord(msg.sender);
  const handle = member?.handle || firstNonEmptyString(legacy.handle);
  const name = firstNonEmptyString(msg.sender_display_name, member?.displayName, legacy.display_name);
  if (handle || name) return memberLabel(handle, name);

  if (pid) return senderKind ? `${pid} (${senderKind})` : pid;
  return senderKind ?? "member";
}

function formatGroupMessages(
  command:string,  data: unknown,
  target: ResolvedGroupTarget,
  style: FormatStyle,
  membersById: ReadonlyMap<string, GroupMemberSummary> = new Map(),
): string {
  const rec = asRecord(data);
  const roomId = String(rec.room_id ?? target.roomId);
  const events = Array.isArray(rec.events) ? rec.events.map(asRecord) : [];
  const deliveries = Array.isArray(rec.deliveries) ? rec.deliveries.map(asRecord) : [];
  const hasMore = rec.has_more === true;
  const link = groupNavLink(roomId);

  const dlvByEventId = new Map<string, Record<string, unknown>[]>();
  for (const d of deliveries) {
    const eid = String(d.event_id ?? "");
    if (!eid) continue;
    const arr = dlvByEventId.get(eid) ?? [];
    arr.push(d);
    dlvByEventId.set(eid, arr);
  }

  const lines: string[] = [
    `${paint.bold(target.title ?? roomId, style)} (${target.handle ? `${paint.cyan(target.handle, style)} · ` : ""}${roomId}) · ${events.length} event(s)${hasMore ? " (more available)" : ""}`,
    ...(link ? [`Link: ${link}`] : []),
  ];

  if (events.length === 0) {
    lines.push(paint.dim("No events in this range.", style));
    return `${lines.join("\n")}\n`;
  }

  lines.push("");
  for (const ev of events) {
    const seq = ev.seq !== undefined ? `#${String(ev.seq)}` : "#?";
    const ts = formatShortTime(ev.created_at);
    const kind = String(ev.kind ?? "");
    const eventId = String(ev.id ?? "");

    if (kind === "message") {
      const msg = asRecord(ev.message);
      const who = formatMessageSender(msg, membersById);
      const body = renderMessageParts(msg.parts) || String(msg.preview_text ?? "");
      const replySuffix = msg.reply_to_seq !== undefined && msg.reply_to_seq !== null ? ` [reply #${String(msg.reply_to_seq)}]` : "";
      lines.push(`${paint.dim(`${seq} [${ts}]`, style)} ${paint.bold(who, style)}${replySuffix}:`);
      lines.push(body);
      if (msg.artifact) lines.push(describeArtifact(msg.artifact));
      const dlvs = dlvByEventId.get(eventId);
      if (dlvs && dlvs.length > 0) {
        const receipts = dlvs
          .map((d) => {
            const targetPid = String(d.target_participant_id ?? "?");
            const targetMember = membersById.get(targetPid);
            const targetLabel = targetMember?.handle
              ? `@${targetMember.handle}`
              : targetMember?.displayName || targetPid;
            const st = String(d.status ?? "?");
            const err = typeof d.error_code === "string" && d.error_code ? `:${d.error_code}` : "";
            return `${targetLabel}=${st}${err}`;
          })
          .join(", ");
        lines.push(paint.dim(`  ↳ deliveries: ${receipts}`, style));
      }
    } else if (kind === "notice") {
      const n = asRecord(ev.notice);
      const actor = String(n.actor_display_name ?? n.actor_user_id ?? "someone");
      const targetHandle = firstNonEmptyString(n.target_handle) || "agent";
      lines.push(
        `${paint.dim(`${seq} [${ts}]`, style)} ${paint.yellow("[private_chat]", style)} ${actor} chatted privately with @${targetHandle}`,
      );
    } else if (kind === "interaction") {
      const ix = asRecord(ev.interaction);
      const role = String(ix.role ?? "approval");
      const status = String(ix.status ?? "pending");
      const title = String(ix.title ?? "Action required");
      const iid = String(ix.interaction_id ?? "");
      const inline = ix.can_answer_inline === true ? "inline" : "open-in-session";
      const summary = typeof ix.summary === "string" && ix.summary.trim() ? ` — ${ix.summary.trim()}` : "";
      const options = Array.isArray(ix.options)
        ? (ix.options as unknown[]).map((o) => String(asRecord(o).label ?? asRecord(o).id ?? "")).filter(Boolean)
        : [];
      const optNote = options.length > 0 ? ` [${options.join(" / ")}]` : "";
      lines.push(
        `${paint.dim(`${seq} [${ts}]`, style)} ${paint.yellow(`[${role}:${status}]`, style)} ${title}${summary}${optNote} ${paint.dim(`(event=${eventId}, id=${iid}, ${inline})`, style)}`,
      );
    } else if (kind === "system") {
      const sys = asRecord(ev.system);
      const sysType = String(sys.system_type ?? "system");
      const text = String(sys.text ?? "");
      lines.push(`${paint.dim(`${seq} [${ts}] [system:${sysType}]`, style)} ${text}`);
    } else {
      lines.push(`${paint.dim(`${seq} [${ts}] [${kind}]`, style)} ${JSON.stringify(ev)}`);
    }
  }

  const firstSeq = events[0]?.seq;
  const lastSeq = events[events.length - 1]?.seq;
  const refLabel = target.handle ?? roomId;
  if (hasMore && firstSeq !== undefined) {
    lines.push("");
    lines.push(paint.dim(`Older messages: '${command} group read ${refLabel} --before-seq ${String(firstSeq)}'`, style));
  }
  if (lastSeq !== undefined) {
    lines.push(paint.dim(`Newer messages: '${command} group read ${refLabel} --after-seq ${String(lastSeq)}'`, style));
  }
  return `${lines.join("\n")}\n`;
}

function formatCatchup(command: string, data: Record<string, unknown>, roomId: string, handle: string): string {
  const rows = (key: string) => Array.isArray(data[key]) ? data[key].map(asRecord) : [];
  const lines = [`${data.title ?? roomId} · @${handle} · ${groupNavLink(roomId) ?? roomId}`];
  const members = rows("members");
  if (members.length) lines.push("Members: " + members.map(m =>
    memberLabel(String(m.handle), String(m.display_name)) + (m.leader ? " (leader)" : m.kind === "human" ? " (human)" : "")
  ).join(", "));
  const events = rows("events");
  for (const e of events) {
    const sender = memberLabel(firstNonEmptyString(e.handle), firstNonEmptyString(e.display_name));
    if (e.kind === "notice") lines.push(`#${e.seq} ${sender} chatted privately with @${e.target_handle}`);
    else lines.push(`#${e.seq} ${sender}${e.reply_to_seq ? ` → #${e.reply_to_seq}` : ""}: ${e.text ?? ""}`);
  }
  const artifacts = rows("artifacts");
  for (const item of artifacts) lines.push(`Artifact: ${describeArtifact(item)}`);
  if (!events.length && !artifacts.length) lines.push("No new messages or artifacts.");
  for (const d of rows("pending_deliveries")) {
    lines.push(`Reply to #${d.event_seq}: ${command} group reply ${d.delivery_id} -`);
  }
  if (data.has_more) lines.push(`More: ${command} group catchup ${roomId} --as ${handle}`);
  return lines.join("\n") + "\n";
}

// ── Main command handler ─────────────────────────────────────────────────────────────────────────────────────────

export async function handleGroupCommand(ctx: OrchesCommandContext,command:string): Promise<number> {
  const { parsed, rest, client, dataDir, env, stdin, stdout, isJson, style, emitJson } = ctx;
  const sub = rest[0] ?? "ls";
  const senderHandle = () => {
    const raw = lastVal(parsed, "as") ?? env.AA_GROUP_HANDLE ?? "";
    const handle = raw.trim().replace(/^@+/u, "");
    return !handle || /^(human|self)$/iu.test(handle) ? undefined : handle;
  };

  if (sub === "artifact") {
    const push = rest[1] === "push";
    if ((!push && rest[1] !== "list") || !rest[2]?.trim() || rest.length !== 3) {
      throw new OrchesUsageError(`Usage: ${command} group artifact push|list <group> [options]`);
    }
    const args = artifactArgs(parsed, push);
    const target = await resolveGroupTarget(ctx, command, rest[2]);
    args.room_id = target.roomId;
    const asHandle = senderHandle();
    if (push && asHandle) args.as_handle = asHandle;
    const tool = push ? "publish_group_artifact" : "list_group_artifacts";
    const result = await client.callTool(tool, args).catch((error: unknown) => {
      if (!push) throw error;
      throw withRetryKeyHint(error, "client-artifact-id", String(args.client_artifact_id));
    });
    recordAndEnrichTarget(dataDir, target);
    const data = asRecord(result.data);
    if (push) data.client_artifact_id = args.client_artifact_id;
    if (isJson) emitJson({ mode: result.mode, tool, data });
    else if (push) {
      stdout.write(`${data.deduplicated ? "Already published" : "Published"} · ${describeArtifact(data.artifact)}\n`);
      stdout.write(`client_artifact_id: ${args.client_artifact_id}\n`);
    } else {
      const rows = Array.isArray(data.artifacts) ? data.artifacts : [];
      stdout.write(rows.length ? rows.map(describeArtifact).join("\n") + "\n" : "No artifacts.\n");
      if (data.next_cursor) stdout.write(`Next page: --cursor ${data.next_cursor}\n`);
    }
    return EXIT_OK;
  }

  if (sub === "ls" || sub === "list") {
    const includeArchived = parsed.booleans.has("archived") || parsed.booleans.has("include-archived");
    const { raw, mode } = await fetchAndCacheLiveGroups(ctx, includeArchived);
    if (isJson) emitJson({ mode, tool: "list_groups", data: raw });
    else stdout.write(formatGroupsList(command,raw, style));
    return EXIT_OK;
  }

  if (sub === "status") {
    let target = await resolveGroupTarget(ctx, command, rest[1]);
    const res = await client.callTool("get_group_status", { room_id: target.roomId });
    const roomObj = asRecord(asRecord(res.data).room);
    target = recordAndEnrichTarget(dataDir, target, typeof roomObj.title === "string" ? roomObj.title : undefined);
    if (res.data && typeof res.data === "object" && !Array.isArray(res.data) && target.handle) {
      (res.data as Record<string, unknown>).handle = target.handle;
    }
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatGroupStatus(res.data, target, style));
    return EXIT_OK;
  }

  if (sub === "members") {
    let target = await resolveGroupTarget(ctx, command, rest[1]);
    const res = await client.callTool("list_group_members", { room_id: target.roomId });
    const rec = asRecord(res.data);
    target = recordAndEnrichTarget(dataDir, target, typeof rec.title === "string" ? rec.title : undefined);
    if (res.data && typeof res.data === "object" && !Array.isArray(res.data) && target.handle) {
      (res.data as Record<string, unknown>).handle = target.handle;
    }
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatGroupMembers(res.data, target, style));
    return EXIT_OK;
  }

  if (sub === "catchup") {
    const handle = senderHandle();
    const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);
    if (!handle || rest.length > 2) {
      throw new OrchesUsageError(`Usage: ${command} group catchup [group] --as <agent> [--limit N]`);
    }
    const target = await resolveGroupTarget(ctx, command, rest[1]);
    const res = await client.callTool("catchup_group", {
      room_id: target.roomId, as_handle: handle, ...(limit !== undefined ? { limit } : {}),
    });
    const data = asRecord(res.data);
    recordAndEnrichTarget(dataDir, target, firstNonEmptyString(data.title));
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data });
    else stdout.write(formatCatchup(command, data, target.roomId, handle));
    return EXIT_OK;
  }

  if (sub === "read") {
    // Validate numeric flags BEFORE any network RPC.
    const afterSeq = parseIntFlag(lastVal(parsed, "after-seq"), "--after-seq", 0, Number.MAX_SAFE_INTEGER);
    const beforeSeq = parseIntFlag(lastVal(parsed, "before-seq"), "--before-seq", 1, Number.MAX_SAFE_INTEGER);
    const limit = parseIntFlag(lastVal(parsed, "limit"), "--limit", 1, 200);

    let target = await resolveGroupTarget(ctx, command, rest[1]);
    const args: Record<string, unknown> = { room_id: target.roomId };
    if (afterSeq !== undefined) args.after_seq = afterSeq;
    if (beforeSeq !== undefined) args.before_seq = beforeSeq;
    if (limit !== undefined) args.limit = limit;

    const res = await client.callTool("read_group_messages", args);
    let membersById = new Map<string, GroupMemberSummary>();
    let resolvedTitle: string | undefined;
    if (!isJson) {
      const eventsList = Array.isArray(asRecord(res.data).events)
        ? (asRecord(res.data).events as unknown[])
        : [];
      if (eventsList.length > 0) {
        try {
          const membersRes = await client.callTool("list_group_members", { room_id: target.roomId });
          const extracted = extractMembersById(membersRes.data);
          membersById = extracted.membersById;
          resolvedTitle = extracted.title;
        } catch {
          // Best-effort member lookup for human-readable handles; degrade gracefully to participant IDs.
        }
      }
    }
    target = recordAndEnrichTarget(dataDir, target, resolvedTitle);
    if (res.data && typeof res.data === "object" && !Array.isArray(res.data) && target.handle) {
      (res.data as Record<string, unknown>).handle = target.handle;
    }
    if (isJson) emitJson({ mode: res.mode, tool: res.tool, data: res.data });
    else stdout.write(formatGroupMessages(command,res.data, target, style, membersById));
    return EXIT_OK;
  }

  if (sub === "post" || sub === "reply") {
    const reply = sub === "reply";
    if (reply && (!/^dlv_[A-Za-z0-9_-]+$/u.test(rest[1] ?? "") ||
        ["delivery", "as", "reply-to-seq", "reply-to-delivery-id"].some(k => parsed.values.has(k)))) {
      throw new OrchesUsageError(`Usage: ${command} group reply <delivery_id> [text | -]`);
    }
    // Validate all flags BEFORE any network RPC.
    const deliveryRaw = lastVal(parsed, "delivery");
    if (
      deliveryRaw !== undefined &&
      !["auto", "queue", "defer", "interrupt"].includes(deliveryRaw)
    ) {
      throw new OrchesUsageError(
        `Invalid --delivery "${deliveryRaw}" (expected auto|queue|defer|interrupt)`,
      );
    }
    const delivery = deliveryRaw && deliveryRaw !== "auto" ? deliveryRaw : undefined;
    const deliveryIds = reply ? [rest[1]!] : allVals(parsed, "reply-to-delivery-id");
    const replyToSeq = parseIntFlag(lastVal(parsed, "reply-to-seq"), "--reply-to-seq", 1, Number.MAX_SAFE_INTEGER);
    const clientMsgId = resolveIdempotencyKeyFlags(parsed, "grp_");
    const asHandle = reply ? undefined : senderHandle();

    const textFlag = lastVal(parsed, "text");
    const promptFile = lastVal(parsed, "prompt-file");
    const useStdin = parsed.booleans.has("stdin");
    const postPos = rest.slice(1);
    if (reply) {
      const sources = [textFlag !== undefined, promptFile !== undefined, useStdin, postPos.length > 1];
      if (sources.filter(Boolean).length !== 1) {
        throw new OrchesUsageError("Provide one reply source: text, '-', --text, --stdin, or --prompt-file");
      }
    }

    let groupRef: string | undefined;
    let content: string | undefined;

    if (promptFile !== undefined) {
      content = stripTrailingNewlines(readFileSync(promptFile, "utf8"));
      if (postPos.length > 0) groupRef = postPos[0];
    } else if (textFlag !== undefined) {
      content = textFlag === "-" ? stripTrailingNewlines(await readAllStdin(stdin)) : textFlag;
      if (postPos.length > 0) groupRef = postPos[0];
    } else if (useStdin) {
      content = stripTrailingNewlines(await readAllStdin(stdin));
      if (postPos.length > 0 && postPos[0] !== "-") groupRef = postPos[0];
    } else if (postPos.length === 0) {
      throw new OrchesUsageError(
        "group post requires message text, '-', '--stdin', '--text', or '--prompt-file'",
        `Example: ${command} group post g1 - <<'EOF'`,
      );
    } else if (postPos.length === 1) {
      const sole = postPos[0]!;
      if (sole === "-") {
        content = stripTrailingNewlines(await readAllStdin(stdin));
      } else if (isLikelyGroupRef(dataDir, sole)) {
        throw new OrchesUsageError(
          `Missing message text for group "${sole}".`,
          `Pass the message after ${sole}, use '--text "..."', '--prompt-file <path>', or pipe via '--stdin' / '-'.`,
        );
      } else {
        content = sole;
      }
    } else {
      groupRef = postPos[0];
      const trailing = postPos.slice(1);
      if (trailing.length === 1 && trailing[0] === "-") {
        content = stripTrailingNewlines(await readAllStdin(stdin));
      } else {
        content = trailing.join(" ");
      }
    }

    if (!content || content.trim() === "") {
      throw new OrchesUsageError("Message text cannot be empty");
    }

    // Reply must never resolve the last room or inherit an unrelated AA_GROUP_HANDLE.
    let target = reply ? undefined : await resolveGroupTarget(ctx, command, groupRef);
    const toolArgs: Record<string, unknown> = {
      ...(target ? { room_id: target.roomId } : {}),
      content,
      client_msg_id: clientMsgId,
      ...(asHandle ? { as_handle: asHandle } : {}),
      ...(delivery ? { delivery } : {}),
      ...(deliveryIds.length ? {in_reply_to_delivery_ids: deliveryIds} : {}),
      ...(replyToSeq !== undefined ? { reply_to_seq: replyToSeq } : {}),
    };

    let res;
    try {
      res = await client.callTool("post_group_message", toolArgs);
    } catch (err) {
      const retryRef = target?.handle ?? target?.roomId;
      throw withRetryKeyHint(
        err,
        "client-msg-id",
        clientMsgId,
        !retryRef ? "If the reply is uncertain," : `If delivery is uncertain, inspect with '${command} group read ${retryRef}' or`,
      );
    }

    const dataObj = asRecord(res.data);
    const resolvedRoom = firstNonEmptyString(asRecord(dataObj.event).room_id);
    if (!target && !resolvedRoom) throw new OrchesClientError("invalid_response", "Missing reply room");
    target = recordAndEnrichTarget(dataDir, target ?? { roomId: resolvedRoom! });
    if (res.data && typeof res.data === "object" && !Array.isArray(res.data)) {
      const mutable = res.data as Record<string, unknown>;
      if (target.handle) mutable.handle = target.handle;
      if (!mutable.client_msg_id) mutable.client_msg_id = clientMsgId;
    }

    if (isJson) {
      emitJson({ mode: res.mode, tool: res.tool, data: res.data });
      return EXIT_OK;
    }

    const ev = asRecord(dataObj.event);
    const seq = ev.seq !== undefined ? `#${String(ev.seq)}` : "";
    const deduplicated = dataObj.deduplicated === true;
    const deliveries = Array.isArray(dataObj.deliveries) ? dataObj.deliveries.map(asRecord) : [];
    const asNote = asHandle ? ` as @${asHandle}` : "";
    const verb = deduplicated ? "Message already posted (deduplicated) to" : "Posted to";
    const link = groupNavLink(target.roomId);
    const lines: string[] = [
      `${verb} ${formatGroupTargetLabel(target, style)}${asNote}${seq ? ` (${seq}, client_msg_id: ${clientMsgId})` : ` (client_msg_id: ${clientMsgId})`}.`,
    ];
    if (deliveries.length > 0) {
      const summary = deliveries
        .map((d) => {
          const pid = String(d.target_participant_id ?? "?");
          const st = String(d.status ?? "?");
          const err = typeof d.error_code === "string" && d.error_code ? `:${d.error_code}` : "";
          return `${pid} (${st}${err})`;
        })
        .join(", ");
      lines.push(`Deliveries: ${summary}`);
    }
    if (link) lines.push(`Link: ${link}`);
    stdout.write(`${lines.join("\n")}\n`);
    return EXIT_OK;
  }

  const sug = suggestCommand(sub, ["ls", "list", "status", "members", "read", "catchup", "reply", "post", "artifact"]);
  throw new OrchesUsageError(
    `Unknown group subcommand: ${sub}`,
    sug ? `Did you mean '${command} group ${sug}'?` : `Run '${command} group --help'.`,
  );
}
