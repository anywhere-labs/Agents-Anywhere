/**
 * Login shell environment lookup for GUI apps on macOS / Linux.
 * GUI apps inherit a minimal PATH, while ACP agents (`claude`, `codex`, `agy`, `pi`, `npx`)
 * live in nvm / Homebrew / ~/.local/bin configured by the user's shell profile.
 */

import { spawn } from "node:child_process";

const TIMEOUT_MS = 5_000;
const MARKER = "__AA_DESKTOP_ENV__";

export function parseEnvOutput(output: string): NodeJS.ProcessEnv {
  const start = output.indexOf(MARKER);
  const body = start >= 0 ? output.slice(start + MARKER.length) : output;
  const env: NodeJS.ProcessEnv = {};
  for (const entry of body.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq > 0) env[entry.slice(0, eq).replace(/^\n+/u, "")] = entry.slice(eq + 1);
  }
  return env;
}

function readFrom(shell: string): Promise<NodeJS.ProcessEnv | null> {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (value: NodeJS.ProcessEnv | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(shell, ["-ilc", `printf '%s' '${MARKER}'; env -0`], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
      env,
    });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // fallback to direct kill
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      finish(null);
    }, TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (code !== 0 || !output.includes(MARKER)) return finish(null);
      const parsed = parseEnvOutput(output);
      finish(Object.keys(parsed).length > 0 ? parsed : null);
    });
  });
}

/** Merges the login shell's environment with ours (keeping explicit app overrides while adopting shell PATH). */
export async function loginShellEnv(): Promise<NodeJS.ProcessEnv> {
  if (process.platform === "win32") {
    const winEnv = { ...process.env };
    delete winEnv.ELECTRON_RUN_AS_NODE;
    return winEnv;
  }
  for (const shell of [process.env.SHELL, "/bin/zsh", "/bin/bash"]) {
    if (!shell) continue;
    const env = await readFrom(shell);
    if (env) {
      const merged = { ...env, ...process.env };
      if (env.PATH) merged.PATH = env.PATH;
      delete merged.ELECTRON_RUN_AS_NODE;
      return merged;
    }
  }
  const fallback = { ...process.env };
  delete fallback.ELECTRON_RUN_AS_NODE;
  return fallback;
}
