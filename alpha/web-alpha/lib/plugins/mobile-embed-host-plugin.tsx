"use client"

/**
 * `MobileEmbedHostPlugin`: Cordis v4 plugin mounted ONLY inside `MobileEmbedProviders`
 * (`AA_MOBILE_EMBED=1` / `/embed`).
 *
 * Suppresses Web's floating SidePanel `[+ ×]` toolbar when the native iOS/Android shell hosts
 * its own Liquid Glass controls (`hideTopControls`), while keeping `/embed?mock=panel` intact.
 */

import type { Context } from "cordis"

import { DefaultSidePanelToolbarActions } from "./builtin-sidepanel-slots"
import type { SidePanelToolbarSlotProps } from "./slot-contracts"

function MobileEmbedSidePanelToolbar(props: SidePanelToolbarSlotProps) {
  if (props.hideTopControls) return null
  return <DefaultSidePanelToolbarActions {...props} />
}

export function MobileEmbedHostPlugin(ctx: Context): void {
  ctx.slots.register(
    { name: "sidepanel.toolbar.actions", id: "mobile-embed-toolbar", priority: 10 },
    MobileEmbedSidePanelToolbar,
  )
}

MobileEmbedHostPlugin.inject = ["slots"] as const
