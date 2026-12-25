/**
 * Human-friendly interactive terminal helpers for `anywhere-cli login` and `anywhere-cli pair`.
 *
 * Design principles:
 * - Zero dependency on interactive TTY features when `--json`, `--non-interactive`, or piped stdio is used.
 * - Headless / SSH-safe: never tries to launch a browser when running over SSH or without a display.
 * - Honors `NO_COLOR` / `FORCE_COLOR` and non-TTY detection cleanly.
 * - All I/O (stdin, stdout, browser launcher, clock) is injectable for deterministic unit tests.
 */

import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { getChannelProfile, type AppChannel } from "../common/channel.js";
import {
  bareOriginControlFallback,
  DEFAULT_CLOUD_SERVER_URL,
  displayServerUrl,
  normalizeCliServerUrl,
  resolveDefaultCloudServerUrl,
} from "../common/paths.js";
import type { LocalAdminAuthStatus, LocalAdminPairing } from "../services/local-admin-service.js";
import { formatTable, paint, resolveFormatStyle, type FormatStyle } from "./orches-format.js";

export interface AnsiStyle {
  formatStyle: FormatStyle;
  bold: (s: string) => string;
  dim: (s: string) => string;
  red: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
}

export {
  bareOriginControlFallback,
  DEFAULT_CLOUD_SERVER_URL,
  displayServerUrl,
  normalizeCliServerUrl,
  resolveDefaultCloudServerUrl,
};

/** Returns true only when launching a desktop browser makes sense (never over SSH or headless Linux). */
export function canOpenBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false;
  if (env.CI && env.CI !== "0" && env.CI !== "false") return false;
  if (platform === "darwin" || platform === "win32") return true;
  if (platform === "linux") {
    return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  }
  return false;
}

/** Best-effort detached browser launch; returns true if a launcher was spawned without throwing. */
export function tryOpenBrowser(
  url: string,
  options: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    noBrowser?: boolean;
    openUrl?: (target: string) => boolean | Promise<boolean>;
  } = {},
): boolean | Promise<boolean> {
  if (options.noBrowser) return false;
  if (!/^https?:\/\//iu.test(url)) return false;
  if (options.openUrl) {
    return options.openUrl(url);
  }
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (!canOpenBrowser(env, platform)) return false;
  try {
    const [cmd, args]: [string, string[]] =
      platform === "darwin"
        ? ["open", [url]]
        : platform === "win32"
          ? ["cmd", ["/c", "start", "", url]]
          : ["xdg-open", [url]];
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
      env,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface StatusLine {
  update(message: string): void;
  clear(): void;
}

/**
 * Single-line progress indicator for waiting states (login approval / pairing reveal).
 * Updates in-place on TTYs; prints once cleanly on non-TTY streams without spamming every second.
 */
export function createStatusLine(
  stdout: Pick<Writable, "write">,
  isTTY: boolean,
): StatusLine {
  let printedOnce = false;
  let activeTtyLine = false;
  return {
    update(message: string) {
      if (isTTY) {
        stdout.write(`\r\x1b[2K${message}`);
        activeTtyLine = true;
      } else if (!printedOnce) {
        stdout.write(`${message}\n`);
        printedOnce = true;
      }
    },
    clear() {
      if (activeTtyLine) {
        stdout.write("\r\x1b[2K");
        activeTtyLine = false;
      }
    },
  };
}

/**
 * Prompts a yes/no question reading a single line from `stdin`.
 * Returns `defaultYes` on blank Enter, `false` on EOF / abort.
 */
export async function promptYesNo(
  stdin: Readable,
  stdout: Pick<Writable, "write">,
  question: string,
  options: { defaultYes?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
  const defaultYes = options.defaultYes ?? false;
  const suffix = defaultYes ? "[Y/n]" : "[y/N]";
  stdout.write(`${question} ${suffix} `);

  if (options.signal?.aborted) {
    stdout.write("\n");
    return false;
  }

  return await new Promise<boolean>((resolve) => {
    let buffer = "";
    let settled = false;

    const finish = (answer: boolean) => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onEnd);
      options.signal?.removeEventListener("abort", onAbort);
      if (typeof stdin.pause === "function") {
        stdin.pause();
      }
      resolve(answer);
    };

    const parseAnswer = (line: string): boolean => {
      const normalized = line.trim().toLowerCase();
      if (normalized === "") return defaultYes;
      if (normalized === "y" || normalized === "yes") return true;
      if (normalized === "n" || normalized === "no") return false;
      return false;
    };

    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      // Ctrl+C (ETX) in raw/cooked streams cancels immediately.
      if (text.includes("\u0003")) {
        stdout.write("\n");
        finish(false);
        return;
      }
      buffer += text;
      const nl = buffer.indexOf("\n");
      if (nl !== -1) {
        const line = buffer.slice(0, nl);
        finish(parseAnswer(line));
      }
    };

    const onEnd = () => {
      if (buffer.length > 0) {
        finish(parseAnswer(buffer));
      } else {
        stdout.write("\n");
        finish(false);
      }
    };

    const onAbort = () => {
      stdout.write("\n");
      finish(false);
    };

    stdin.on("data", onData);
    stdin.once("end", onEnd);
    stdin.once("error", onEnd);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (typeof stdin.resume === "function") {
      stdin.resume();
    }
  });
}

export function cliAnsi(isTTY: boolean, env: NodeJS.ProcessEnv = process.env): AnsiStyle {
  const formatStyle = resolveFormatStyle(isTTY, env);
  return {
    formatStyle,
    bold: (s: string) => paint.bold(s, formatStyle),
    dim: (s: string) => paint.dim(s, formatStyle),
    red: (s: string) => paint.red(s, formatStyle),
    green: (s: string) => paint.green(s, formatStyle),
    yellow: (s: string) => paint.yellow(s, formatStyle),
    cyan: (s: string) => paint.cyan(s, formatStyle),
  };
}

export function formatLoginBanner(input: {
  serverUrl: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string | null;
  accessLevel: string;
  browserOpened: boolean;
  style: AnsiStyle;
}): string {
  const s = input.style;
  const openUrl = input.verificationUriComplete ?? input.verificationUri;
  const lines = [
    "",
    `${s.bold("Sign in to Agents Anywhere")} ${s.dim(`(${displayServerUrl(input.serverUrl)} · ${input.accessLevel})`)}`,
    "",
    `  ${s.dim("Code:")}  ${s.bold(s.cyan(input.userCode))}`,
    `  ${s.dim("URL:")}   ${openUrl}`,
    "",
    input.browserOpened
      ? s.dim("Opened your browser automatically. Confirm the code above to continue.")
      : s.dim(`Open the URL above on any device and confirm code ${input.userCode}.`),
    "",
  ];
  return lines.join("\n");
}

export function formatLoginSuccess(input: {
  auth: LocalAdminAuthStatus | null;
  serverUrl: string;
  online: boolean;
  mode: string | null;
  fromOrches?: boolean;
  channel?: AppChannel;
  style: AnsiStyle;
}): string {
  const s = input.style;
  const profile = getChannelProfile(input.channel);
  const [orchesCmd, cliCmd] = profile.cliCommandNames;
  const identity =
    input.auth?.user?.email ||
    input.auth?.user?.name ||
    input.auth?.user?.id ||
    "account";
  const access = input.auth?.access_level ?? "device";
  const lines = [
    `${s.green("✓")} ${s.bold(`Signed in as ${identity}`)} ${s.dim(`(${access} access)`)}`,
    `  ${s.dim("Server:")} ${displayServerUrl(input.auth?.server_url ?? input.serverUrl)}`,
  ];
  if (input.fromOrches) {
    lines.push(`  ${s.dim("Next:")}   Run ${s.bold(`${orchesCmd} devices`)} to inspect your authorized devices.`);
  } else if (input.online) {
    lines.push(`  ${s.dim("Device:")} Online (${input.mode ?? "normal"} mode)`);
  } else {
    lines.push(
      `  ${s.dim("Next:")}   Run ${s.bold(`${cliCmd} online`)} to allow remote access to this device.`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatRelativeExpiry(expiresAtIso: string, nowMs = Date.now()): string {
  const exp = Date.parse(expiresAtIso);
  if (!Number.isFinite(exp)) return "-";
  const diffSec = Math.round((exp - nowMs) / 1000);
  if (diffSec <= 0) return "expired";
  if (diffSec < 60) return `in ${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  return sec > 0 ? `in ${min}m ${sec}s` : `in ${min}m`;
}

function formatPairingStatusBadge(status: string, style: AnsiStyle): string {
  switch (status) {
    case "awaiting_allow":
      return style.yellow("awaiting allow");
    case "pending_reveal":
      return style.cyan("exchanging keys");
    case "awaiting_approval":
      return style.cyan("verify code");
    case "approved":
      return style.green("approved");
    case "rejected":
    case "invalidated":
      return style.red(status);
    default:
      return style.dim(status);
  }
}

export function formatPairingsTable(
  pairings: readonly LocalAdminPairing[],
  style: AnsiStyle,
  nowMs = Date.now(),
): string {
  if (pairings.length === 0) {
    return `${style.dim("No active pairing requests.")}\n`;
  }
  const rows = pairings.map((p) => [
    formatPairingStatusBadge(p.status, style),
    p.platform ? `${p.client_label} (${p.platform})` : p.client_label,
    p.sas_code ? style.bold(style.cyan(p.sas_code)) : style.dim("-"),
    formatRelativeExpiry(p.expires_at, nowMs),
    p.pairing_id.length > 14 ? `${p.pairing_id.slice(0, 12)}…` : p.pairing_id,
  ]);
  const table = formatTable(["STATUS", "CLIENT", "CODE", "EXPIRES", "ID"], rows, style.formatStyle);
  const hasActive = pairings.some(
    (p) =>
      p.status === "awaiting_allow" ||
      p.status === "pending_reveal" ||
      p.status === "awaiting_approval",
  );
  const hint = hasActive
    ? `\n${style.dim("Tip:")} Run ${style.bold("anywhere-cli pair")} to walk through pairing interactively.\n`
    : "\n";
  return `${table}${hint}`;
}

export function formatPairingAllowBanner(
  pairing: LocalAdminPairing,
  style: AnsiStyle,
  nowMs = Date.now(),
): string {
  const client = pairing.platform
    ? `${pairing.client_label} (${pairing.platform})`
    : pairing.client_label;
  return [
    "",
    style.bold("Incoming encrypted pairing request"),
    "",
    `  ${style.dim("Client:")}   ${client}`,
    `  ${style.dim("Expires:")}  ${formatRelativeExpiry(pairing.expires_at, nowMs)}`,
    `  ${style.dim("ID:")}       ${style.dim(pairing.pairing_id)}`,
    "",
  ].join("\n");
}

export function formatPairingSasBanner(
  pairing: LocalAdminPairing,
  style: AnsiStyle,
  nowMs = Date.now(),
): string {
  const client = pairing.platform
    ? `${pairing.client_label} (${pairing.platform})`
    : pairing.client_label;
  return [
    "",
    style.bold("Compare this verification code with the other device's screen:"),
    "",
    `    ${style.bold(style.cyan(pairing.sas_code ?? "????-????"))}`,
    "",
    `  ${style.dim("Client:")}   ${client}`,
    `  ${style.dim("Expires:")}  ${formatRelativeExpiry(pairing.expires_at, nowMs)}`,
    "",
  ].join("\n");
}
