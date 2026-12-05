import type { MessageKey } from "@/lib/i18n"

/** The client surface this window is: the Desktop app, or a browser. */
export type ClientSurface = "desktop" | "web"

export interface ClientAuthor {
  /** A localized name for a client we know; anything else keeps the label it sent (without the principal prefix). */
  name: { key: MessageKey } | { text: string }
  /** The author is this window's own client, so the thread needs no attribution. */
  own: boolean
}

const LOCAL_CLIENT = /^local_client(?::([A-Za-z0-9._-]{1,64}))?$/

/**
 * A message's `aa/author_label` is the caller's mesh principal — `local_client:desktop` for the Desktop app's own
 * local tunnel, `local_client` for the local CLI. Those are not names; map the ones we know, drop the rest to their
 * readable label, and flag a client that is this window (a message you wrote here shows no author at all).
 */
export function clientAuthorOf(
  author: string,
  surface: ClientSurface,
  ownClientId?: string | null
): ClientAuthor | null {
  if (ownClientId && author === ownClientId) return { name: { key: "conv.authorOtherClient" }, own: true }
  // A remote client names itself by its generated id (`cli_web_…`): the same Web/Desktop client code on another
  // window or device. The id itself tells the user nothing.
  if (/^cli_[a-z0-9]+_[0-9a-f]+$/i.test(author)) return { name: { key: "conv.authorOtherClient" }, own: false }
  const local = LOCAL_CLIENT.exec(author)
  if (local) {
    const who = local[1]
    if (!who) return { name: { key: "conv.authorLocal" }, own: false }
    if (who === "cli") return { name: { key: "conv.authorLocal" }, own: false }
    if (who === "desktop") return { name: { key: "conv.authorDesktop" }, own: surface === "desktop" }
    if (who === "web") return { name: { key: "conv.authorWeb" }, own: surface === "web" }
    return { name: { text: who }, own: false }
  }
  if (author === "local_admin") return { name: { key: "conv.authorLocalAdmin" }, own: surface === "desktop" }
  return null
}
