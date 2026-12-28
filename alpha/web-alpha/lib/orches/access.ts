import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { DeviceRecord } from "@/lib/types/v3"

export type CliBlock = "offline" | "shared" | "install"

export function cliBlock(device?: DeviceRecord): CliBlock | undefined {
  if (device?.orches_cli_installed === true) return
  if (device?.presence !== "online") return "offline"
  return device.ownership === "shared" ? "shared" : "install"
}

type Installer = Pick<DeviceTunnelManager, "installOrchesCli" | "installOrchesSkills">
type Result = { installed: boolean; error?: "orches.cliInstallFailed" | "orches.skillInstallFailed" }
const pending = new WeakMap<Installer, Map<string, Promise<Result>>>()

// A device can have many rows in the session picker. Share the operation per connection.
export function installCli(manager: Installer, device: DeviceRecord): Promise<Result> {
  if (device.presence !== "online" || device.ownership === "shared")
    return Promise.resolve({ installed: false, error: "orches.cliInstallFailed" })
  const jobs = pending.get(manager) ?? new Map<string, Promise<Result>>()
  const running = jobs.get(device.id)
  if (running) return running
  const job = runInstall(manager, device).finally(() => jobs.delete(device.id))
  jobs.set(device.id, job)
  pending.set(manager, jobs)
  return job
}

async function runInstall(manager: Installer, device: DeviceRecord): Promise<Result> {
  let installed = false
  try {
    const cli = await manager.installOrchesCli(device)
    installed = cli.ok && cli.status?.cli_installed === true
    if (!installed) return { installed, error: "orches.cliInstallFailed" }
    const skills = await manager.installOrchesSkills(device)
    return skills.ok ? { installed } : { installed, error: "orches.skillInstallFailed" }
  } catch {
    return { installed, error: installed ? "orches.skillInstallFailed" : "orches.cliInstallFailed" }
  }
}
