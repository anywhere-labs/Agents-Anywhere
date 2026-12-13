import { z } from "meshcall";

export const ProxyModeSchema = z.enum(["system", "direct", "custom"]);

export const ProxySettingsSchema = z
  .object({
    mode: ProxyModeSchema,
    url: z.string().nullable(),
    no_proxy: z.string().nullable(),
  })
  .meta({ id: "ProxySettings" });

export const ProxySettingsInputSchema = z
  .object({
    mode: ProxyModeSchema,
    url: z.string().nullable().optional(),
    no_proxy: z.string().nullable().optional(),
  })
  .meta({ id: "ProxySettingsInput" });

/**
 * Distinct schema IDs for `aa.v3.Device` so single-module Swift/Kotlin codegen
 * does not emit duplicate `ProxySettings` / `ProxySettingsInput` structs alongside `aa.v3.Agents`.
 */
export const TerminalProxySettingsSchema = z
  .object({
    mode: ProxyModeSchema,
    url: z.string().nullable(),
    no_proxy: z.string().nullable(),
  })
  .meta({ id: "TerminalProxySettings" });

export const TerminalProxySettingsInputSchema = z
  .object({
    mode: ProxyModeSchema,
    url: z.string().nullable().optional(),
    no_proxy: z.string().nullable().optional(),
  })
  .meta({ id: "TerminalProxySettingsInput" });
