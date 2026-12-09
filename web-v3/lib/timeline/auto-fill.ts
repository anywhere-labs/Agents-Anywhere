/**
 * Viewport auto-fill helpers for paginated conversation threads.
 *
 * When entering a conversation that has earlier history (`has_more === true`), the initial frame can contain only a
 * few short turns whose combined height does not even fill the viewport, leaving the thread unscrollable so scroll-top
 * pagination can never trigger. These helpers decide when to fetch additional older pages until the first screen is
 * genuinely filled and scrollable, with strict bounds against errors or non-advancing pages.
 */

/** Minimum vertical overflow beyond `clientHeight` (exceeds both the 24px scroller threshold and 96px autoload margin). */
export const MIN_SCROLLABLE_OVERFLOW_PX = 120

/** Safety ceiling on consecutive automatic fill fetches per session open to prevent runaway pagination. */
export const MAX_AUTO_FILL_PAGES = 10

export interface AutoFillCheckParams {
  hasMore: boolean
  loadingOlder: boolean
  connecting: boolean
  historyLoading: boolean
  offline: boolean
  hasConnectError: boolean
  scrollHeight: number
  clientHeight: number
  attempts: number
  stopped: boolean
}

export function shouldAutoFillOlderHistory(params: AutoFillCheckParams): boolean {
  if (
    !params.hasMore ||
    params.loadingOlder ||
    params.connecting ||
    params.historyLoading ||
    params.offline ||
    params.hasConnectError ||
    params.stopped
  ) {
    return false
  }
  if (params.clientHeight <= 0) return false
  if (params.attempts >= MAX_AUTO_FILL_PAGES) return false
  return params.scrollHeight - params.clientHeight < MIN_SCROLLABLE_OVERFLOW_PX
}

export function didOlderHistoryAdvance(
  before: { messageCount: number; floorSeq?: number },
  after: { messageCount: number; floorSeq?: number }
): boolean {
  if (after.messageCount > before.messageCount) return true
  if (
    after.floorSeq !== undefined &&
    (before.floorSeq === undefined || after.floorSeq < before.floorSeq)
  ) {
    return true
  }
  return false
}
