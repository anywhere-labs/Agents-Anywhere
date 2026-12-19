/**
 * Side questions on any agent whose adapter can fork and delete a conversation (`aap-fork`): the generic way, for
 * agents with no side question of their own. The hub forks the session into a hidden copy (`withHiddenFork`); here the
 * copy is put in the most restrictive mode it offers, asked the question with instructions to answer and change
 * nothing, any approval or question it raises is turned down, and the answer is what it says last in that turn. The
 * hub deletes the copy afterwards; the conversation itself is never touched.
 *
 * Unlike the agents' own ways (Claude Code, Codex), most adapters cannot fork while a turn is running, so this
 * answers between turns only (`busy` otherwise).
 */

import { randomUUID } from "node:crypto";

import type { AapHandler, Interaction, Selection, Session, TimelineItem, Turn, WatchEvent } from "@anywhere-labs/aap";

import { SideQuestionError, type SideQuestionAnswer } from "./side-question.js";

export interface HiddenFork {
  handler: AapHandler;
  /** The fork's id in the agent (not a composite id). */
  sessionId: string;
  session: Session;
}

/** What the fork is told: the question, with the rules of a side question around it. */
export function forkSideQuestionPrompt(question: string): string {
  return [
    "[Side question] This is a side question about the conversation so far, asked without continuing it.",
    "Answer it directly in a single reply. Do not continue, redo or complete any earlier task, plan or request, and do not modify anything: no edits, no commands or tools that change files, git, configuration or any other state. Reading or searching files is fine if you need to.",
    "",
    `Question: ${question}`,
  ].join("\n");
}

/** Mode values from most to least restrictive that a side question should run in, as adapters name them. */
const RESTRICTIVE_MODES: readonly RegExp[] = [
  /^read[-_ ]?only$/i,
  /^plan$/i,
  /^(ask|default|request[-_]review|suggest|untrusted|manual|normal)$/i,
];

/**
 * How to put the fork in the most restrictive mode it offers: `values` to set for each of its mode selections (role
 * `mode` or `permission`, as adapters name them; `null` when they are all there already, or it has none), or `refuse`
 * when one offers nothing that holds back changes (only auto or full access).
 */
export function restrictiveMode(selections: readonly Selection[] | undefined): { values: Record<string, string> | null } | { refuse: string } {
  const modes = (selections ?? []).filter((s) => (s.role === "mode" || s.role === "permission") && s.kind === "single" && s.options?.length);
  const values: Record<string, string> = {};
  for (const mode of modes) {
    const option = RESTRICTIVE_MODES.map((pattern) => mode.options!.find((o) => pattern.test(o.value))).find(Boolean);
    if (!option) return { refuse: `none of its modes (${mode.options!.map((o) => o.value).join(", ")}) asks before changing anything` };
    if (option.value !== mode.value) values[mode.id] = option.value;
  }
  return { values: Object.keys(values).length > 0 ? values : null };
}

const REJECT_ACTION = /\b(reject|deny|decline|disallow|refuse|cancel|abort|skip|dismiss|no)\b/i;
const ALLOW_ACTION = /\b(allow|approve|accept|yes|always|proceed|continue|run)\b/i;

/** The button that turns an interaction down, if it has one (never one whose id or label also reads as allowing). */
export function rejectActionOf(interaction: Interaction): string | null {
  const words = (a: { id: string; label: string }) => [a.id.replace(/[_-]+/g, " "), a.label];
  const candidates = interaction.actions
    .filter((a) => a.kind === "button")
    .filter((a) => !words(a).some((w) => ALLOW_ACTION.test(w)) && words(a).some((w) => REJECT_ACTION.test(w)));
  return candidates[0]?.id ?? null;
}

function textOf(item: TimelineItem): string {
  if (item.type !== "message") return "";
  return item.parts
    .map((p) => (p.type === "text" || p.type === "snippet" ? p.text : ""))
    .join("")
    .trim();
}

/** What a turn says in the end: its messages after the last tool call, else its last message; `null` if nothing. */
export function answerOfTurn(turn: Pick<Turn, "items">): string | null {
  const items = [...turn.items].sort((a, b) => a.seq - b.seq);
  const lastTool = items.map((i) => i.type).lastIndexOf("tool");
  const after = items.slice(lastTool + 1).map(textOf).filter(Boolean);
  if (after.length > 0) return after.join("\n\n");
  const said = items.map(textOf).filter(Boolean);
  return said.at(-1) ?? null;
}

/**
 * Asks the question on a hidden fork and waits for the turn to end. Interactions are turned down as they come (a turn
 * that waits on one it cannot turn down is interrupted and fails); aborting or timing out interrupts the turn.
 */
export async function answerOnFork(
  fork: HiddenFork,
  question: string,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<SideQuestionAnswer> {
  const { handler, sessionId } = fork;
  if (signal?.aborted) throw new SideQuestionError("aborted", "the side question was cancelled");
  const watchAbort = new AbortController();
  const stop = () => watchAbort.abort();
  signal?.addEventListener("abort", stop, { once: true });
  let reason: "timeout" | null = null;
  const timer = setTimeout(() => {
    reason = "timeout";
    watchAbort.abort();
  }, timeoutMs);
  let turnId: string | null = null;
  try {
    const restrictive = restrictiveMode(fork.session.selections);
    if ("refuse" in restrictive) throw new SideQuestionError("unsafe", `a side question could change things here: ${restrictive.refuse}`);
    if (restrictive.values) {
      await handler.setSelections({ session_id: sessionId, values: restrictive.values }, { signal: watchAbort.signal });
    }
    const sent = await handler.send(
      { session_id: sessionId, client_msg_id: `aa_btw_${randomUUID()}`, parts: [{ type: "text", text: forkSideQuestionPrompt(question) }] },
      { signal: watchAbort.signal },
    );
    if (sent.outcome === "queued") throw new SideQuestionError("agent_error", "the agent queued the side question instead of answering it");
    turnId = sent.turn_id;
    const turns = new Map<string, Turn>();
    const declined = new Set<string>();
    for await (const event of handler.watchSession({ session_id: sessionId }, { signal: watchAbort.signal }) as AsyncIterable<WatchEvent>) {
      if (event.type === "snapshot") {
        for (const turn of event.snapshot.turns) turns.set(turn.id, turn);
        await declineAll(handler, sessionId, event.snapshot.interactions, declined);
      } else if (event.type === "turn_upsert") {
        turns.set(event.turn.id, event.turn);
      } else if (event.type === "item_upsert") {
        const turn = turns.get(event.turn_id);
        if (turn) {
          const items = turn.items.filter((i) => i.id !== event.item.id);
          turns.set(event.turn_id, { ...turn, items: [...items, event.item] });
        }
      } else if (event.type === "interactions_upsert") {
        await declineAll(handler, sessionId, event.interactions, declined);
      } else if (event.type === "session_deleted") {
        throw new SideQuestionError("exited", "the agent dropped the side question's conversation");
      }
      const turn = turns.get(turnId);
      if (!turn || turn.status === "running") continue;
      if (turn.status === "completed") return { answer: answerOfTurn(turn) };
      if (turn.status === "error") throw new SideQuestionError("agent_error", turn.error?.message || "the agent stopped with an error");
      // Interrupted: by us (an interaction it could not turn down), or by the agent.
      const answer = answerOfTurn(turn);
      if (answer) return { answer };
      throw new SideQuestionError("agent_error", "the agent needed an approval a side question cannot give; ask in the conversation instead");
    }
    if (reason === "timeout" || signal?.aborted) throw new Error("watch ended");
    throw new SideQuestionError("exited", "the agent stopped reporting on the side question");
  } catch (err) {
    if (err instanceof SideQuestionError && reason === null) throw err;
    if (reason === "timeout") throw new SideQuestionError("timeout", `no answer in ${Math.round(timeoutMs / 1000)}s`);
    if (signal?.aborted) throw new SideQuestionError("aborted", "the side question was cancelled");
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    watchAbort.abort();
    if (turnId !== null && (reason === "timeout" || signal?.aborted)) {
      await handler.interrupt({ session_id: sessionId }, {}).catch(() => undefined);
    }
  }

  async function declineAll(h: AapHandler, sid: string, interactions: readonly Interaction[], done: Set<string>) {
    for (const interaction of interactions) {
      if (done.has(interaction.id)) continue;
      done.add(interaction.id);
      const action = rejectActionOf(interaction);
      if (action) {
        await h.interact({ session_id: sid, interaction_id: interaction.id, action_id: action }, {}).catch(() => undefined);
      } else if (interaction.blocking) {
        await h.interrupt({ session_id: sid }, {}).catch(() => undefined);
      }
    }
  }
}

/** The answer in an agent's reply to its own side question over ACP (`{ answer }`; `null`: nothing to say). */
export function acpSideQuestionAnswer(result: unknown): string | null {
  const answer = result && typeof result === "object" ? (result as { answer?: unknown }).answer : undefined;
  if (answer === null) return null;
  if (typeof answer !== "string") throw new SideQuestionError("agent_error", "the agent answered the side question in a form AA does not know");
  return answer.trim() === "" ? null : answer;
}
