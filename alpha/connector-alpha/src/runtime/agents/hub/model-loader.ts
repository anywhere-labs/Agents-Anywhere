import { AapError, type Selection, type SelectionValue } from "@anywhere-labs/aap";
import type { CallerIdentity } from "../../../common/caller.js";
import { isDependentEffortSelection, isModelSelection, isPermissionSelection } from "../selection-policy.js";

const field = "aa_load_model_list_v1";
type Values = Record<string, SelectionValue>;

export function canOfferLoader(caller: CallerIdentity | undefined): boolean {
  if (!caller || caller.shareId || caller.role === "collaborator") return false;
  if (caller.clientPlatform === "desktop") return caller.kind === "local_client" && caller.surface === "local";
  if (caller.clientPlatform !== "ios" || caller.role !== "owner" || !caller.e2ePeerKey) return false;
  return (caller.kind === "lan_e2e_client" && caller.surface === "lan") ||
    (caller.kind === "remote_e2e_client" && caller.surface === "remote" && !!caller.tunnelSealed &&
      !!caller.tunnelId && caller.clientId === "e2e:" + caller.e2ePeerKey);
}

// Initial and manual inspections look alike. Only an explicit choice asks for live options.
// Alternate on retry so clients prune the failed draft rather than submitting it on create.
export function loadChoice(agent: string, attach: boolean, english: boolean, failed?: SelectionValue): Selection {
  const tr = (zh: string, en: string) => english ? en : zh;
  const action = failed === "load-" + agent ? "retry-" + agent : "load-" + agent;
  const start = attach ? tr("连接并加载模型", "Connect and load models") : tr("启动并加载模型", "Start and load models");
  return {
    id: field, kind: "single", role: "model", placement: "primary", label: tr("加载模型", "Load models"),
    value: "idle", options: [
      { value: "idle", label: failed ? tr("模型未加载", "Models unavailable") : tr("按需选模型", "Choose a model") },
      {
        value: action, label: failed ? tr("重试加载模型", "Retry loading models") : start,
        description: attach ? tr("只连接已运行的助手", "Connect only if already running")
          : tr("只启动当前助手，不发送消息", "Start this agent without sending a message"),
      },
    ],
  };
}

export function parseLoad(agent: string, input: Values | undefined, allowed: boolean) {
  if (!input || !Object.hasOwn(input, field)) return { load: false, values: input };
  const { [field]: action, ...rest } = input;
  if (!allowed || (action !== "load-" + agent && action !== "retry-" + agent && action !== "idle")) {
    throw new AapError("invalid_argument", "Select the current agent again.");
  }
  return { load: action !== "idle", action, values: Object.keys(rest).length ? rest : undefined };
}

export function rejectLoadField(input: Values | undefined): void {
  if (input && Object.hasOwn(input, field)) {
    throw new AapError("invalid_argument", "Wait for the model list to load first.");
  }
}

// iOS prunes the action once the model choices replace it. It still computes the
// create diff against the cold baseline, so newly introduced permissions would
// become explicit picks. Keep the full warm baseline and explicit settings.
export function visibleOptions(all: Selection[], draft: Values, loading: boolean): Selection[] {
  const isModelOption = (s: Selection) => !isPermissionSelection(s) &&
    (isModelSelection(s, s.id) || isDependentEffortSelection(s, s.id));
  const keys = Object.keys(draft);
  const modelOnly = keys.length > 0 && keys.every(id => {
    const sel = all.find(s => s.id === id);
    return sel ? isModelOption(sel) : isModelSelection(undefined, id) || isDependentEffortSelection(undefined, id);
  });
  return loading || modelOnly ? all.filter(s => s.id !== field && isModelOption(s)) : all;
}
