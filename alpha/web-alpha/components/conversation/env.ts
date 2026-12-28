// What the thread needs from whoever hosts it (the web app, or the native app through the bridge). The thread itself
// never talks to a network: answering, opening, copying, rewinding, forking, and slot subscriptions go out through here.
import { createContext, useContext } from 'react'
import type { ControlsConfig } from 'streamdown'
import type { SlotSnapshot, SlotWatchEvent } from '@/lib/aap/web-client'
import type { AppNavRoute } from '@/lib/nav-links'
import type { Session } from '@/lib/types/v3'
import type { ComposerMention } from '@/lib/workbench/composer-mentions'

/** `drive`: a `drive:/…` reference from a reply (assistant-and-files-proposal §6.3); `app_route`: validated `aa://…` / app route. */
export type OpenTarget =
  | { kind: 'url'; url: string }
  | { kind: 'file'; path: string; line?: number }
  | { kind: 'drive'; ref: string }
  | { kind: 'app_route'; route: AppNavRoute }

export interface ThreadEnv {
  /** The reader's account name: answers by them read "你". */
  me: string
  mentionOrigin?: { deviceId: string; deviceName?: string }
  /**
   * Who sent a message or answered a request, from the Connector's principal (`user:<id>/client:<id>`, `e2e:<key>`)
   * and source platform (`desktop` / `web` / `web_mobile` / `ios` / `android` / `cli` / `mcp`):
   * null when originating from the same platform as the viewer (nothing is shown), else a label to show.
   */
  whoIs?: (
    author: string,
    authorPlatform?: string,
    authorUserId?: string,
    authorName?: string
  ) => string | null
  /**
   * True when a user message originated from another user (collaborator on an owned device, or the device owner /
   * another collaborator on a shared device). Collaborator messages align on the left edge instead of the right.
   */
  isOtherUser?: (author?: string, authorUserId?: string) => boolean
  /** `host`: the native app draws the approval buttons (its dock); the thread only marks the waiting call. */
  approvals: 'inline' | 'host'
  reduceMotion: boolean
  /** Where an attachment's bytes come from (`aa-app://device-file/...` on mobile, a local preview on the web). */
  imageSrc: (path: string, mime: string, name: string, opts?: { cacheBust?: string | number }) => string
  /**
   * Where `imageSrc` has nothing yet (an image this browser did not send): read the bytes from the device and resolve
   * an object URL, or null when it cannot be read. Pass `{ force: true }` to bypass caches on manual refresh.
   */
  loadImage?: (path: string, mime: string, opts?: { force?: boolean }) => Promise<string | null>
  /** Monotonic epoch bumped by the host when manually refreshing a thread or subagent panel so image caches bust. */
  imageRefreshEpoch?: number
  answer: (request_id: string, option_id: string, input?: unknown) => void
  open: (target: OpenTarget) => void
  /** Open a subagent's timeline in the host's side panel (when omitted, e.g. mobile embed, it expands inline). */
  openSubagent?: (subagentId: string, title?: string) => void
  /** Insert or submit a Codex `:codex-followup` prompt into the conversation composer. */
  sendFollowup?: (prompt: string) => void
  /** Navigate to another thread on the same device (e.g. from Codex `::created-thread`). */
  openThread?: (threadId: string) => void
  /** Navigate to or open an inline `@` mention pill rendered inside a sent user message. */
  openMention?: (mention: ComposerMention) => void
  /** Optional predicate indicating which mention pills are interactive in this host. */
  canOpenMention?: (mention: ComposerMention) => boolean
  copy: (text: string) => void
  rewind?: (message_id: string, filesRestorable?: boolean) => void
  /** Ask for the last reply again: the host resends the prompt `message_id` (a rewind with the same text). */
  regenerate?: (message_id: string) => void
  fork?: (message_id: string) => void
  /** Open the host's Export Context flow (offered on the last completed turn). */
  exportContext?: () => void
  /** Optional AAP v0.1 slot reader/watcher for expanding Subagent timeline slots live. */
  getSlot?: (slotId: string) => Promise<SlotSnapshot>
  watchSlot?: (slotId: string, signal?: AbortSignal) => AsyncIterable<SlotWatchEvent>
  sessionMeta?: Pick<Session, 'id' | 'agent' | 'cwd' | 'title'>
  /** True when the session belongs to this Desktop app's own local Connector device. */
  isLocalDevice?: boolean
  haptic?: (style: 'light' | 'medium' | 'success') => void
  /** Streamdown's table / diagram buttons. The renderer turns fullscreen off (native has its own sheets). */
  markdownControls?: ControlsConfig
}

const noop = () => {}

export const ThreadEnvContext = createContext<ThreadEnv>({
  me: '',
  approvals: 'inline',
  reduceMotion: false,
  imageSrc: () => '',
  answer: noop,
  open: noop,
  copy: noop,
})

export const useThreadEnv = () => useContext(ThreadEnvContext)
