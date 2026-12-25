import os from "node:os";

/**
 * The user's current login shell on POSIX, read from the account database on every call.
 *
 * `$SHELL` is fixed when the Connector starts (systemd fills it from the account at service start; a launchd agent or
 * a terminal passes on its own), so after `chsh` it keeps pointing at the old shell until the Connector restarts.
 * SSH reads the account on every connection; terminals and one-shot commands should behave the same way.
 * Falls back to `$SHELL`, then `/bin/sh`, when the account has no usable shell.
 */
export function loginShell(
  env: NodeJS.ProcessEnv = process.env,
  readAccountShell: () => string | null | undefined = accountShell,
): string {
  const fromAccount = usableShell(readAccountShell());
  if (fromAccount) return fromAccount;
  return usableShell(env.SHELL) ?? "/bin/sh";
}

function accountShell(): string | null | undefined {
  try {
    return os.userInfo().shell;
  } catch {
    // No account entry for this uid (some containers).
    return undefined;
  }
}

function usableShell(value: string | null | undefined): string | undefined {
  const shell = value?.trim();
  if (!shell || shell.includes("\0")) return undefined;
  // Accounts that may not log in interactively: not a shell to open a terminal in.
  if (/(^|\/)(nologin|false)$/.test(shell)) return undefined;
  return shell;
}
