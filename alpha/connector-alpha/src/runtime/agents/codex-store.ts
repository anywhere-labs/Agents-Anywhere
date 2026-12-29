import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";

const storeCli =
  /^[a-z]:\\(?:Program Files\\)?WindowsApps\\OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(?:x64|arm64)__2p2nqsd0c76g0\\app\\resources\\codex\.exe$/i;

async function registeredPackage(): Promise<string | undefined> {
  if (process.platform !== "win32" || !process.env.SystemRoot) return;
  const ps = win32.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // Fixed query for the current user. Never interpolate a configured command into PowerShell.
  const query = [
    "$ErrorActionPreference = 'Stop'",
    "$packages = @(Appx\\Get-AppxPackage -Name OpenAI.Codex | Where-Object {",
    "  $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and",
    "  $_.SignatureKind -eq 'Store' -and $_.Status -eq 'Ok' -and !$_.IsDevelopmentMode",
    "})",
    "if ($packages.Count -eq 1) { [Console]::Write($packages[0].InstallLocation) }",
  ].join("\n");
  const { stdout } = await promisify(execFile)(
    ps,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query],
    { windowsHide: true, timeout: 4000, maxBuffer: 8192 },
  );
  return stdout.trim() || undefined;
}

async function isFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) throw new Error("Not a regular file");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Recover a vanished Store version for this launch only. Never rewrite settings or search PATH. */
export async function resolveCodexStoreCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  lookup = registeredPackage,
  check = isFile,
): Promise<string> {
  if (platform !== "win32" || !storeCli.test(command)) return command;
  try {
    if (await check(command)) return command;
    const location = await lookup();
    if (!location) return command;
    const candidate = location + "\\app\\resources\\codex.exe";
    if (storeCli.test(candidate) && (await check(candidate))) return candidate;
  } catch {
    // Keep the normal probe/spawn error on access denial, failed package queries or timeouts.
  }
  return command;
}
