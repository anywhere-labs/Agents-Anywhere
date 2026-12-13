import { z } from "meshcall";

export const DeviceRemoteUpdateStatusSchema = z.enum([
  "unsupported",
  "idle",
  "checking",
  "up_to_date",
  "available",
  "downloading",
  "ready",
  "installing",
  "error",
]);

export const DeviceRemoteUpdateStateSchema = z
  .object({
    /** Whether a host Desktop app is attached and supports remote update control. */
    supported: z.boolean(),
    /** Whether unattended quit-and-relaunch update is supported on this host build. */
    can_auto_install: z.boolean(),
    status: DeviceRemoteUpdateStatusSchema,
    current_version: z.string(),
    latest_version: z.string().nullable(),
    release_notes: z.string().nullable(),
    release_date: z.string().nullable(),
    progress_percent: z.number().int().min(0).max(100).nullable(),
    downloaded_bytes: z.number().int().nonnegative(),
    total_bytes: z.number().int().nonnegative().nullable(),
    bytes_per_second: z.number().int().nonnegative().nullable(),
    last_checked_at: z.string().nullable(),
    error: z.string().nullable(),
    error_detail: z.string().nullable(),
  })
  .meta({ id: "DeviceRemoteUpdateState" });

export const DeviceInstallUpdateResponseSchema = z
  .object({
    accepted: z.literal(true),
    state: DeviceRemoteUpdateStateSchema,
  })
  .meta({ id: "DeviceInstallUpdateResponse" });

export const LocalAdminHostUpdateActionSchema = z.enum(["check", "start", "cancel", "install"]);

export const LocalAdminHostUpdateCommandSchema = z
  .object({
    command_id: z.string(),
    action: LocalAdminHostUpdateActionSchema,
  })
  .meta({ id: "LocalAdminHostUpdateCommand" });

export type DeviceRemoteUpdateStatus = z.infer<typeof DeviceRemoteUpdateStatusSchema>;
export type DeviceRemoteUpdateState = z.infer<typeof DeviceRemoteUpdateStateSchema>;
export type LocalAdminHostUpdateAction = z.infer<typeof LocalAdminHostUpdateActionSchema>;
export type LocalAdminHostUpdateCommand = z.infer<typeof LocalAdminHostUpdateCommandSchema>;

export function createUnsupportedRemoteUpdateState(currentVersion: string): DeviceRemoteUpdateState {
  return {
    supported: false,
    can_auto_install: false,
    status: "unsupported",
    current_version: currentVersion,
    latest_version: null,
    release_notes: null,
    release_date: null,
    progress_percent: null,
    downloaded_bytes: 0,
    total_bytes: null,
    bytes_per_second: null,
    last_checked_at: null,
    error: null,
    error_detail: null,
  };
}
