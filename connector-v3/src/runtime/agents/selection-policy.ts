import type { Selection, SelectionValue } from "@anywhere-labs/aap";

const PERMISSION_SELECTION_IDS = new Set(["mode", "permission", "sandbox"]);
const DEPENDENT_EFFORT_IDS = new Set(["effort", "reasoning_effort", "thought_level", "thinking"]);
const DEPENDENT_EFFORT_ROLES = new Set(["effort", "thought_level", "reasoning"]);
const CREATE_ONLY_SELECTION_IDS = new Set(["agent", "workspace"]);

export function isPermissionSelection(sel: Pick<Selection, "id" | "role">): boolean {
  return (
    sel.role === "mode" ||
    sel.role === "permission" ||
    sel.role === "sandbox" ||
    PERMISSION_SELECTION_IDS.has(sel.id)
  );
}

export function isModelSelection(sel: Pick<Selection, "id" | "role"> | undefined, selId: string): boolean {
  return sel?.role === "model" || selId === "model";
}

export function isDependentEffortSelection(sel: Pick<Selection, "id" | "role"> | undefined, selId: string): boolean {
  return (sel !== undefined && DEPENDENT_EFFORT_ROLES.has(sel.role)) || DEPENDENT_EFFORT_IDS.has(selId);
}

export function isCreateOnlySelectionId(selId: string): boolean {
  return CREATE_ONLY_SELECTION_IDS.has(selId);
}

export function filterRememberedSelections(
  selections: readonly Selection[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const permIds = new Set<string>(PERMISSION_SELECTION_IDS);
  for (const sel of selections) {
    if (isPermissionSelection(sel)) permIds.add(sel.id);
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(values)) {
    if (!permIds.has(key)) out[key] = val;
  }
  return out;
}

export function selectionValues(selections: readonly Selection[]): Record<string, SelectionValue> {
  const values: Record<string, SelectionValue> = {};
  for (const s of selections) {
    if (s.kind === "multi") {
      if (s.values !== undefined) values[s.id] = [...s.values];
    } else if (s.value !== undefined) {
      values[s.id] = s.value;
    }
  }
  return values;
}

export function valueFitsSelection(sel: Selection, value: SelectionValue): boolean {
  if (sel.disabled) return false;
  if (sel.kind === "toggle") return typeof value === "boolean";
  if (sel.kind === "multi") {
    return (
      Array.isArray(value) &&
      (sel.options === undefined || value.every((v) => sel.options!.some((o) => o.value === v)))
    );
  }
  return typeof value === "string" && (sel.options === undefined || sel.options.some((o) => o.value === value));
}

export function withSelectionValue(sel: Selection, value: SelectionValue): Selection {
  if (sel.kind === "multi") return { ...sel, values: value as string[] };
  return { ...sel, value: value as string | boolean };
}

export function isRememberedSelectionCompatible(
  managedPrefixes: readonly string[],
  sel: Pick<Selection, "id" | "role"> | undefined,
  selId: string,
  value: unknown,
): boolean {
  if (!isModelSelection(sel, selId) || typeof value !== "string") return true;
  if (managedPrefixes.length === 0) return true;
  return managedPrefixes.some((prefix) => value.startsWith(prefix));
}

export function prioritizeManagedModelSelections(
  managedPrefixes: readonly string[],
  selections: readonly Selection[],
): Selection[] {
  if (managedPrefixes.length === 0 || selections.length === 0) return [...selections];
  return selections.map((sel) => {
    if (sel.kind !== "single" || !sel.options?.length || !isModelSelection(sel, sel.id)) return sel;
    const buckets: Array<NonNullable<typeof sel.options>> = managedPrefixes.map(() => []);
    const others: NonNullable<typeof sel.options> = [];
    for (const opt of sel.options) {
      const idx = managedPrefixes.findIndex((prefix) => opt.value.startsWith(prefix));
      if (idx >= 0) buckets[idx]!.push(opt);
      else others.push(opt);
    }
    const managed = buckets.flat();
    if (managed.length === 0 || others.length === 0) return sel;
    return { ...sel, options: [...managed, ...others] };
  });
}

/**
 * Filter remembered per-agent preferences for pre-session `inspectContext` or `createSession`:
 * - Always excludes permission selections (`mode`/`permission`/`sandbox`).
 * - Excludes remembered models that do not match any active AA-managed provider prefix.
 * - Drops dependent effort/thinking preferences whenever the explicit draft/create picks a different model,
 *   so the adapter computes the newly picked model's real default reasoning level instead of replaying a stale one.
 */
export function filterCompatibleRememberedDraft(
  lastConfig: Record<string, unknown>,
  explicit: Record<string, SelectionValue>,
  managedPrefixes: readonly string[],
): Record<string, SelectionValue> {
  const modelChanged =
    explicit.model !== undefined &&
    typeof explicit.model === "string" &&
    explicit.model !== lastConfig.model;
  const filtered = filterRememberedSelections([], lastConfig) as Record<string, SelectionValue>;
  const out: Record<string, SelectionValue> = {};
  for (const [id, val] of Object.entries(filtered)) {
    if (val === undefined) continue;
    if (modelChanged && isDependentEffortSelection(undefined, id)) continue;
    if (!isRememberedSelectionCompatible(managedPrefixes, undefined, id, val)) continue;
    out[id] = val;
  }
  return out;
}
