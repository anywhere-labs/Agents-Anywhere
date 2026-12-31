import type { MenuItemConstructorOptions } from "electron";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const agents = { codex: "Codex", antigravity: "Antigravity", dsh: "DSH NEXT" };
type Agent = keyof typeof agents;
type Mode = "auto" | "demand" | "attach";
type Policy = Record<Agent, Mode>;
const fileName = "agent-startup.json";
const ids = Object.keys(agents) as Agent[];

export function readStartupPolicy(dir: string, strict = false): Policy {
  const policy: Policy = { codex: "auto", antigravity: "auto", dsh: "auto" };
  try {
    const file = join(dir, fileName);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return policy;
    if (!st.isFile() || st.size > 2048) throw new Error("Invalid startup file");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved?.version !== 1) throw new Error("Unknown startup settings version");
    for (const id of ids) {
      const value = saved.modes?.[id];
      if (value !== "auto" && value !== "demand" && !(id === "dsh" && value === "attach")) {
        throw new Error("Invalid startup mode");
      }
      policy[id] = value;
    }
    return policy;
  } catch (error) {
    if (strict) throw error;
    // A damaged file must not silently relax an existing connect-only preference.
    return { codex: "demand", antigravity: "demand", dsh: "attach" };
  }
}

export function setStartupMode(dir: string, id: Agent, mode: Mode): void {
  if (mode === "attach" && id !== "dsh") throw new Error("Unsupported startup mode");
  const modes = { ...readStartupPolicy(dir, true), [id]: mode };
  const file = join(dir, fileName);
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify({ version: 1, modes }), { flag: "wx", mode: 0o600 });
  try {
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* Already gone or inaccessible. */ }
    throw error;
  }
}

export function startupMenu(
  dir: string,
  tr: (zh: string, en: string) => string,
  refresh: () => void,
  failed: () => void,
): MenuItemConstructorOptions {
  const settings = readStartupPolicy(dir);
  const labels = {
    auto: tr("自动启动", "Automatic"),
    demand: tr("按需启动", "On demand"),
    attach: tr("仅连接", "Connect only"),
  };
  const submenu: MenuItemConstructorOptions[] = ids.map(id => ({
    label: id === "antigravity" ? tr("反重力", agents[id]) : agents[id],
    submenu: (Object.keys(labels) as Mode[]).filter(mode => mode !== "attach" || id === "dsh").map(mode => ({
      label: labels[mode], type: "radio" as const, checked: settings[id] === mode,
      click: () => {
        try { setStartupMode(dir, id, mode); } catch { failed(); }
        refresh();
      },
    })),
  }));
  submenu.push({ type: "separator" }, {
    enabled: false, label: tr("下次启动本机托管的 Connector 时生效", "Applies on next managed Connector start"),
  });
  return { label: tr("助手启动方式", "Agent startup"), submenu };
}
