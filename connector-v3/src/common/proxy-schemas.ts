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
