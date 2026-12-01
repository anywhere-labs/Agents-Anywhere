import { z } from "meshcall";

export const SortModeSchema = z.enum(["recent", "manual"]);
export type SortMode = z.infer<typeof SortModeSchema>;

export const DeviceModeSchema = z.enum(["encrypted", "normal"]);
export type DeviceMode = z.infer<typeof DeviceModeSchema>;

export const ProjectRecordSchema = z
  .object({
    id: z.string(),
    cwd: z.string(),
    name: z.string(),
    pinned: z.boolean(),
    sort_key: z.string(),
    archived: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .meta({ id: "ProjectRecord" });
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const SessionCapabilitiesSchema = z
  .object({
    steer: z.enum(["native", "none"]),
    fork: z.boolean(),
    rewind: z.boolean(),
    delete: z.boolean(),
    image: z.boolean(),
    resource_link: z.boolean(),
  })
  .meta({ id: "SessionCapabilities" });
export type SessionCapabilities = z.infer<typeof SessionCapabilitiesSchema>;

export const SessionMetaSchema = z
  .object({
    id: z.string(),
    acp_session_id: z.string(),
    agent: z.string(),
    cwd: z.string(),
    branch: z.string().optional(),
    title: z.string(),
    pinned: z.boolean(),
    sort_key: z.string(),
    unread: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    config: z.record(z.string(), z.unknown()),
    capabilities: SessionCapabilitiesSchema.optional(),
    forked_from: z.string().optional(),
  })
  .meta({ id: "SessionMeta" });
export type SessionMeta = z.infer<typeof SessionMetaSchema>;

export const HydrationErrorSchema = z
  .object({
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
  })
  .meta({ id: "HydrationError" });
export type HydrationError = z.infer<typeof HydrationErrorSchema>;

export const HydrationLoadStateSchema = z
  .object({
    state: z.enum(["loading", "ready", "failed"]),
    error: HydrationErrorSchema.optional(),
  })
  .meta({ id: "HydrationLoadState" });
export type HydrationLoadState = z.infer<typeof HydrationLoadStateSchema>;

export const TimelineItemKindSchema = z.enum([
  "user_message",
  "steer_message",
  "assistant_text",
  "thinking",
  "tool_call",
  "subagent_ref",
  "compaction",
  "system_notice",
]);
export type TimelineItemKind = z.infer<typeof TimelineItemKindSchema>;

export const ResourceLinkRefSchema = z
  .object({
    uri: z.string(),
    name: z.string().optional(),
    mime_type: z.string().optional(),
    path: z.string().optional(),
  })
  .meta({ id: "ResourceLinkRef" });
export type ResourceLinkRef = z.infer<typeof ResourceLinkRefSchema>;

export const TimelineItemSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    item_id: z.string(),
    kind: TimelineItemKindSchema,
    created_at: z.string(),
    updated_at: z.string().optional(),
    text: z.string().optional(),
    streaming: z.boolean().optional(),
    tool_call_id: z.string().optional(),
    tool_name: z.string().optional(),
    tool_title: z.string().optional(),
    tool_kind: z.string().optional(),
    tool_status: z.enum(["pending", "in_progress", "completed", "failed"]).optional(),
    tool_input: z.unknown().optional(),
    tool_output: z.unknown().optional(),
    slot_id: z.string().optional(),
    attachments: z.array(ResourceLinkRefSchema).optional(),
    author_device_id: z.string().optional(),
    author_label: z.string().optional(),
    client_msg_id: z.string().optional(),
  })
  .meta({ id: "TimelineItem" });
export type TimelineItem = z.infer<typeof TimelineItemSchema>;

export const TurnStatusSchema = z.enum(["running", "completed", "interrupted", "error"]);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

export const TurnSchema = z
  .object({
    turn_id: z.string(),
    status: TurnStatusSchema,
    started_at: z.string(),
    ended_at: z.string().optional(),
    items: z.array(TimelineItemSchema),
  })
  .meta({ id: "Turn" });
export type Turn = z.infer<typeof TurnSchema>;

export const ApprovalOptionSchema = z
  .object({
    option_id: z.string(),
    label: z.string(),
    kind: z.string().optional(),
  })
  .meta({ id: "ApprovalOption" });
export type ApprovalOption = z.infer<typeof ApprovalOptionSchema>;

export const ApprovalItemSchema = z
  .object({
    approval_id: z.string(),
    tool_call_id: z.string().optional(),
    title: z.string(),
    description: z.string().optional(),
    status: z.enum(["pending", "approved", "rejected", "cancelled", "expired"]),
    options: z.array(ApprovalOptionSchema),
    chosen_option_id: z.string().optional(),
    resolved_by_device_id: z.string().optional(),
    resolved_by_label: z.string().optional(),
    created_at: z.string(),
    resolved_at: z.string().optional(),
  })
  .meta({ id: "ApprovalItem" });
export type ApprovalItem = z.infer<typeof ApprovalItemSchema>;

export const SessionErrorEntrySchema = z
  .object({
    error_id: z.string(),
    code: z.string(),
    message: z.string(),
    severity: z.enum(["warning", "error"]),
    created_at: z.string(),
  })
  .meta({ id: "SessionErrorEntry" });
export type SessionErrorEntry = z.infer<typeof SessionErrorEntrySchema>;

export const PlanEntrySchema = z
  .object({
    entry_id: z.string(),
    content: z.string(),
    status: z.enum(["pending", "in_progress", "completed", "cancelled"]),
    priority: z.string().optional(),
  })
  .meta({ id: "PlanEntry" });
export type PlanEntry = z.infer<typeof PlanEntrySchema>;

export const GoalEntrySchema = z
  .object({
    goal_id: z.string(),
    title: z.string(),
    status: z.enum(["active", "completed", "cancelled"]),
  })
  .meta({ id: "GoalEntry" });
export type GoalEntry = z.infer<typeof GoalEntrySchema>;

export const QueuedPromptItemSchema = z
  .object({
    queue_id: z.string(),
    client_msg_id: z.string().optional(),
    text: z.string(),
    created_at: z.string(),
    author_device_id: z.string().optional(),
    author_label: z.string().optional(),
  })
  .meta({ id: "QueuedPromptItem" });
export type QueuedPromptItem = z.infer<typeof QueuedPromptItemSchema>;

export const ContextUsageSchema = z
  .object({
    input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
    cached_tokens: z.number().int().nonnegative().optional(),
    context_window: z.number().int().nonnegative().optional(),
    total_tokens: z.number().int().nonnegative().optional(),
    updated_at: z.string().optional(),
  })
  .meta({ id: "ContextUsage" });
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const SessionInteractionsSchema = z
  .object({
    approvals: z.array(ApprovalItemSchema),
    errors: z.array(SessionErrorEntrySchema),
    goals: z.array(GoalEntrySchema),
    plans: z.array(PlanEntrySchema),
    queued: z.array(QueuedPromptItemSchema),
    usage: ContextUsageSchema.optional(),
  })
  .meta({ id: "SessionInteractions" });
export type SessionInteractions = z.infer<typeof SessionInteractionsSchema>;

export const SlotSummarySchema = z
  .object({
    id: z.string(),
    kind: z.enum(["subagent", "task"]),
    title: z.string(),
    agent_type: z.string().optional(),
    status: z.enum(["running", "completed", "failed", "cancelled"]),
    background: z.boolean(),
    started_at: z.string(),
    ended_at: z.string().optional(),
    item_count: z.number().int().nonnegative(),
  })
  .meta({ id: "SlotSummary" });
export type SlotSummary = z.infer<typeof SlotSummarySchema>;

export const SessionSnapshotSchema = z
  .object({
    meta: SessionMetaSchema,
    load: HydrationLoadStateSchema,
    timeline_epoch: z.string(),
    timeline: z.array(TurnSchema),
    cutoff_seq: z.number().int().nonnegative(),
    has_more: z.boolean(),
    interactions: SessionInteractionsSchema,
    subagents: z.array(SlotSummarySchema),
    tasks: z.array(SlotSummarySchema),
  })
  .meta({ id: "SessionSnapshot" });
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;

export const SlotSnapshotSchema = z
  .object({
    slot: SlotSummarySchema,
    timeline_epoch: z.string(),
    timeline: z.array(TurnSchema),
    interactions: SessionInteractionsSchema,
  })
  .meta({ id: "SlotSnapshot" });
export type SlotSnapshot = z.infer<typeof SlotSnapshotSchema>;

export const TimelineUpdateKindSchema = z.enum([
  "turn_upsert",
  "item_upsert",
  "slot_upsert",
  "meta_upsert",
  "interactions_upsert",
  "load_upsert",
  "snapshot_required",
]);
export type TimelineUpdateKind = z.infer<typeof TimelineUpdateKindSchema>;

export const TimelineUpdateEventSchema = z
  .object({
    kind: TimelineUpdateKindSchema,
    epoch: z.string(),
    turn: TurnSchema.optional(),
    turn_id: z.string().optional(),
    items: z.array(TimelineItemSchema).optional(),
    slot: SlotSummarySchema.optional(),
    meta: SessionMetaSchema.optional(),
    interactions: SessionInteractionsSchema.optional(),
    load: HydrationLoadStateSchema.optional(),
    reason: z.string().optional(),
  })
  .meta({ id: "TimelineUpdateEvent" });
export type TimelineUpdateEvent = z.infer<typeof TimelineUpdateEventSchema>;

export function emptyInteractions(): SessionInteractions {
  return {
    approvals: [],
    errors: [],
    goals: [],
    plans: [],
    queued: [],
  };
}
