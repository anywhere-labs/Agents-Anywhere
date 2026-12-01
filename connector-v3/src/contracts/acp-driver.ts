import type {
  ApprovalOption,
  ContextUsage,
  GoalEntry,
  PlanEntry,
  ResourceLinkRef,
  SlotSummary,
  TurnStatus,
} from "./timeline-types.js";

export type AcpProtocolVersion = 1 | 2;

export type AgentProcessState = "disabled" | "starting" | "running" | "error";

export interface AgentConfigOptionChoice {
  value: string;
  label: string;
  description?: string;
}

export interface AgentConfigOption {
  id: string;
  name: string;
  category?: string;
  type: "select" | "boolean" | "string";
  currentValue?: unknown;
  options?: AgentConfigOptionChoice[];
}

export interface AgentAuthMethod {
  id: string;
  name: string;
  description?: string;
  type?: string;
  args?: string[];
}

export interface NormalizedAgentCapabilities {
  protocolVersion: AcpProtocolVersion;
  agentName: string;
  agentTitle?: string;
  agentVersion?: string;
  supportsSteer: "native" | "none";
  supportsFork: boolean;
  supportsRewind: boolean;
  supportsDelete: boolean;
  supportsTitle: boolean;
  supportsStatus: boolean;
  supportsImage: boolean;
  supportsResourceLink: boolean;
  supportsProviders: boolean;
  configOptions: AgentConfigOption[];
  authMethods: AgentAuthMethod[];
}

export interface AcpListedSession {
  acpSessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: string;
  raw?: Record<string, unknown>;
}

export interface AcpPromptAttachment {
  kind: "resource_link" | "image";
  uri?: string;
  path?: string;
  name?: string;
  mimeType?: string;
  dataBase64?: string;
}

export interface AcpPromptInput {
  text: string;
  attachments?: AcpPromptAttachment[];
  clientMsgId?: string;
  config?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface AcpCreateSessionParams {
  cwd: string;
  config?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface AcpCreateSessionResult {
  acpSessionId: string;
  configOptions?: AgentConfigOption[];
}

export type NormalizedAcpEvent =
  | {
      type: "turn_started";
      turnId?: string;
      startedAt?: string;
      replaying?: boolean;
    }
  | {
      type: "user_item";
      itemId?: string;
      text: string;
      steer?: boolean;
      attachments?: ResourceLinkRef[];
      createdAt?: string;
      clientMsgId?: string;
      replaying?: boolean;
    }
  | {
      type: "assistant_item";
      itemId?: string;
      text: string;
      delta?: boolean;
      streaming?: boolean;
      createdAt?: string;
      replaying?: boolean;
    }
  | {
      type: "thinking_item";
      itemId?: string;
      text: string;
      delta?: boolean;
      streaming?: boolean;
      createdAt?: string;
      replaying?: boolean;
    }
  | {
      type: "tool_call_upsert";
      toolCallId: string;
      toolName?: string;
      title?: string;
      kind?: string;
      status?: "pending" | "in_progress" | "completed" | "failed";
      input?: unknown;
      output?: unknown;
      createdAt?: string;
      replaying?: boolean;
    }
  | {
      type: "compaction";
      itemId?: string;
      text?: string;
      createdAt?: string;
      replaying?: boolean;
    }
  | {
      type: "approval_requested";
      approvalId: string;
      toolCallId?: string;
      title: string;
      description?: string;
      options: ApprovalOption[];
      createdAt?: string;
      replaying?: boolean;
    }
  | {
      type: "approval_resolved";
      approvalId: string;
      status: "approved" | "rejected" | "cancelled" | "expired";
      chosenOptionId?: string;
      resolvedAt?: string;
      replaying?: boolean;
    }
  | {
      type: "plan_updated";
      plans: PlanEntry[];
      replaying?: boolean;
    }
  | {
      type: "goal_updated";
      goals: GoalEntry[];
      replaying?: boolean;
    }
  | {
      type: "usage_updated";
      usage: ContextUsage;
      replaying?: boolean;
    }
  | {
      type: "slot_upsert";
      slot: Omit<SlotSummary, "item_count"> & { item_count?: number };
      replaying?: boolean;
    }
  | {
      type: "slot_event";
      slotId: string;
      event: Exclude<NormalizedAcpEvent, { type: "slot_event" }>;
      replaying?: boolean;
    }
  | {
      type: "turn_completed";
      turnId?: string;
      status: Exclude<TurnStatus, "running">;
      endedAt?: string;
      errorCode?: string;
      errorMessage?: string;
      replaying?: boolean;
    }
  | {
      type: "session_error";
      code: string;
      message: string;
      severity?: "warning" | "error";
      replaying?: boolean;
    }
  | {
      type: "config_options_updated";
      configOptions: AgentConfigOption[];
      replaying?: boolean;
    }
  | {
      type: "session_title_updated";
      title: string;
      replaying?: boolean;
    };

export type AcpEventListener = (acpSessionId: string, event: NormalizedAcpEvent) => void;

/**
 * Unified driver contract implemented by `AcpV2Driver` (primary) and
 * `AcpV1Driver` (pluggable fallback). Enforces the hard gate during
 * `initialize()`: an agent must support both session listing and history replay.
 */
export interface AcpDriver {
  readonly protocolVersion: AcpProtocolVersion;
  readonly capabilities: NormalizedAgentCapabilities;

  initialize(): Promise<NormalizedAgentCapabilities>;
  listSessions(): Promise<AcpListedSession[]>;
  createSession(params: AcpCreateSessionParams): Promise<AcpCreateSessionResult>;

  /**
   * Replays full session history into `onEvent` using:
   * - ACP v2: `session/resume({ sessionId, replayFrom: { type: "start" } })`
   * - ACP v1: `session/load({ sessionId })`
   */
  replaySession(acpSessionId: string, onEvent: (event: NormalizedAcpEvent) => void): Promise<void>;

  prompt(acpSessionId: string, input: AcpPromptInput): Promise<void>;
  steer?(acpSessionId: string, input: AcpPromptInput): Promise<void>;
  cancel(acpSessionId: string): Promise<void>;
  answerApproval(acpSessionId: string, approvalId: string, optionId: string): Promise<void>;
  forkSession?(acpSessionId: string, turnId?: string): Promise<AcpCreateSessionResult>;
  rewindSession?(acpSessionId: string, turnId: string): Promise<void>;
  setConfigOption?(acpSessionId: string, optionId: string, value: unknown): Promise<AgentConfigOption[]>;
  deleteSession?(acpSessionId: string): Promise<void>;
  onEvent(listener: AcpEventListener): () => void;
  close(): Promise<void>;
}
