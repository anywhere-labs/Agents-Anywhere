"use client"

import { usePathname, useRouter } from "next/navigation"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react"

import { isDesktopApp, type DesktopStateSnapshot } from "@/lib/platform/desktop"
import { useWorkbench, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import { sessionHref } from "@/lib/workbench/tree"

import { useRadarFeed } from "./feed"
import { parsePrefs, projectRadar, radarKey, transitions, type Item, type Prefs, type Source, type Watch } from "./model"

type WatchPatch = Partial<Omit<Watch, "key">>
type OptionsPatch = Partial<Omit<Prefs, "watches">>

export type RadarController = {
  sources: Source[]
  items: Item[]
  prefs: Prefs
  follow: (deviceId: string, sessionId: string) => void
  update: (key: string, patch: WatchPatch) => void
  configure: (patch: OptionsPatch) => void
  visit: (item: Item) => void
  acknowledgeRead: (deviceId: string, sessionId: string) => void
  mark: (item: Item, read: boolean) => void
  alerts: Item[]
  dismiss: (key: string) => void
}

const EMPTY_PREFS = parsePrefs(null)
const EMPTY_SOURCES: Source[] = []
const EMPTY_ITEMS: Item[] = []
const MAX_ALERTS = 4
const MAX_ALERTS_PER_DEVICE = 2
const useClientLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect

/** Do not use a common anonymous bucket, a rotating credential, or the Connector's process nonce. */
export function radarStorageKey(
  account: { accountId: string; serverUrl: string } | null,
  desktop: boolean,
  state: DesktopStateSnapshot | null,
): string | null {
  if (!desktop) {
    return account ? `aa-v3.radar.${JSON.stringify(["web", account.serverUrl, account.accountId])}` : null
  }
  const profile = state?.status?.active_profile_id
  const localId = state?.localConnection?.deviceId
  // A data directory alone cannot distinguish different local profiles. The machine id is the local-only
  // Connector instance id when there is no profile; the account's token never goes into the key.
  if (!state?.dataDir || (!profile && !localId)) return null
  return `aa-v3.radar.${JSON.stringify([
    "desktop", state.dataDir, profile ? ["profile", profile] : ["machine", localId], account?.serverUrl, account?.accountId,
  ])}`
}

function sameWatch(a: Watch, b: Watch) {
  return a.key === b.key && a.alias === b.alias && a.pinned === b.pinned &&
    a.readAt === b.readAt && a.forceUnread === b.forceUnread
}

/** Read overrides refer to the observed session version, not the browser's (possibly skewed) clock. */
export function markPatch(watch: Watch, source: Source | undefined, read: boolean): WatchPatch {
  return { readAt: Math.max(0, watch.readAt ?? 0, source?.updated ?? 0), forceUnread: !read }
}

/** Never turn a missing placeholder, user-supplied href, or an unsafe path segment into a link. */
export function radarVisitHref(source: Source): string | undefined {
  const parts = [source.deviceId, source.sessionId]
  // Desktop's app:// static export rejects decoded slashes and dot-segments.
  if (parts.some((id) => !id.trim() || id === "." || id === ".." || id.includes("/") || id.includes("\\") || id.includes("\0"))) return
  try {
    return sessionHref(source.deviceId, source.sessionId)
  } catch {
    // encodeURIComponent rejects malformed Unicode (lone surrogates).
  }
}

type Alert = Pick<Item, "key" | "status">
type Snapshot = { prefs: Prefs; subscriptions: Watch[]; alerts: Alert[]; generation: object | null }
type Observation = {
  item: Item
  latestVersion: number
  consumedUnread?: number
  nativeRunning: boolean
  deferred?: { since: Item; outstanding: Set<string> }
}
const EMPTY_SNAPSHOT: Snapshot = { prefs: EMPTY_PREFS, subscriptions: [], alerts: [], generation: null }
const serverSnapshot = () => EMPTY_SNAPSHOT

/** Owns preferences and the in-app attention queue for one mounted account/instance only. */
export class RadarStore {
  private snapshot = EMPTY_SNAPSHOT
  private loaded = false
  private readonly listeners = new Set<() => void>()
  private baseline = new Map<string, Observation>()
  private swarm?: boolean
  private generation: object | null = null
  private readonly marks = new Map<string, Promise<void>>()
  private readonly manualMarks = new Map<string, { token: symbol; version: number }>()

  constructor(
    private readonly storageKey: string | null,
    private readonly getStorage: () => Pick<Storage, "getItem" | "setItem"> = () => window.localStorage,
  ) {}

  getSnapshot = (): Snapshot => {
    if (!this.loaded && this.storageKey) {
      this.loaded = true
      try {
        const raw = this.getStorage().getItem(this.storageKey)
        if (raw) {
          const prefs = parsePrefs(JSON.parse(raw))
          this.snapshot = { ...this.snapshot, prefs, subscriptions: prefs.watches.map(({ key }) => ({ key })) }
        }
      } catch {
        // Corrupt/disallowed storage starts with defaults; changes still work for this mount.
      }
    }
    return this.snapshot
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(next: Snapshot) {
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }

  changePrefs(change: (prefs: Prefs) => Prefs) {
    if (!this.storageKey) return
    const snapshot = this.getSnapshot()
    const { prefs } = snapshot
    const next = parsePrefs(change(prefs))
    if (next.watches.length === prefs.watches.length && next.watches.every((w, i) => sameWatch(w, prefs.watches[i]!))) {
      next.watches = prefs.watches
    }
    if (next.watches === prefs.watches && next.mode === prefs.mode && next.mini === prefs.mini &&
        next.swarm === prefs.swarm && next.position?.x === prefs.position?.x && next.position?.y === prefs.position?.y) return

    const keys = new Set(next.watches.map((w) => w.key))
    for (const key of this.baseline.keys()) if (!keys.has(key)) this.baseline.delete(key)
    for (const key of this.manualMarks.keys()) if (!keys.has(key)) this.manualMarks.delete(key)
    try {
      this.getStorage().setItem(this.storageKey, JSON.stringify(next))
    } catch {
      // Private mode or storage quota does not make the feature inoperable.
    }
    // Alias, pin and read edits are UI state, not subscription inputs.
    const subscriptions = next.watches.length === snapshot.subscriptions.length &&
      next.watches.every((w, i) => w.key === snapshot.subscriptions[i]?.key)
      ? snapshot.subscriptions
      : next.watches.map(({ key }) => ({ key }))
    this.publish({ ...snapshot, prefs: next, subscriptions, alerts: snapshot.alerts.filter((alert) => keys.has(alert.key)) })
  }

  update(key: string, patch: WatchPatch) {
    this.changePrefs((prefs) => ({
      ...prefs,
      watches: prefs.watches.map((watch) => watch.key === key ? { ...watch, ...patch, key } : watch),
    }))
  }

  dismiss(key: string) {
    const snapshot = this.getSnapshot()
    const alerts = snapshot.alerts.filter((alert) => alert.key !== key)
    if (alerts.length !== snapshot.alerts.length) this.publish({ ...snapshot, alerts })
  }

  mark(key: string, patch: WatchPatch) {
    const token = Symbol("radar-mark")
    this.manualMarks.set(key, { token, version: patch.readAt ?? 0 })
    this.update(key, patch)
    this.dismiss(key)
    return token
  }

  acknowledgeMark(key: string, token: symbol) {
    if (this.manualMarks.get(key)?.token !== token) return
    // The connector accepted the write. Let the authoritative feed drive the indicator again, so
    // opening the same session elsewhere can clear a successful mark-unread without a new version.
    this.update(key, { readAt: undefined, forceUnread: undefined })
  }

  /** Keep native read/unread writes ordered for one session, even when clicked in rapid succession. */
  queueMark(key: string, sync: () => Promise<unknown> | undefined) {
    const next = (this.marks.get(key) ?? Promise.resolve()).then(sync).then(() => {}, () => {})
    this.marks.set(key, next)
    void next.then(() => { if (this.marks.get(key) === next) this.marks.delete(key) })
    return next
  }

  observe(items: Item[], sources: Source[], swarm: boolean, generation: object | null) {
    const snapshot = this.getSnapshot()
    const reset = this.generation !== generation || this.swarm !== swarm
    const before = reset ? new Map<string, Observation>() : this.baseline
    this.generation = generation
    this.swarm = swarm
    const next = new Map<string, Observation>()
    const events: Item[] = []
    if (generation) {
      const byKey = new Map(sources.map((source) => [source.key, source]))
      const watched = new Set(snapshot.prefs.watches.map(({ key }) => key))
      for (const item of items) {
        if (!watched.has(item.key)) continue
        const old = before.get(item.key)
        // An older non-offline frame cannot erase the latest transition and re-arm it on replay.
        if (old && item.status !== "offline" && item.updated < old.latestVersion) {
          next.set(item.key, old)
          continue
        }
        let nativeRunning = byKey.get(item.key)?.status === "running" ||
          Boolean(old?.nativeRunning && (item.status === "running" || item.status === "waiting" || item.unread))
        let consumedUnread = old?.consumedUnread
        let deferred = old?.deferred
        const isBaseline = !old || old.item.status === "offline"
        if (item.status === "offline" || !item.unread) {
          deferred = undefined
        } else {
          const outstanding = new Set(deferred?.outstanding)
          // When a result arrives at the same time the team stream goes away, keep the last known workers.
          if (!deferred) {
            for (const { id, phase } of old?.item.members ?? []) {
              if (phase === "running" || phase === "waiting") outstanding.add(id)
            }
          }
          for (const { id, phase } of item.members) {
            if (phase === "running" || phase === "waiting") outstanding.add(id)
            if (phase === "completed" || phase === "failed" || phase === "cancelled") outstanding.delete(id)
          }
          if (outstanding.size || deferred) deferred = { since: deferred?.since ?? old?.item ?? item, outstanding }
        }

        if (item.status === "unread") {
          // Earlier workers may have already been confirmed terminal and subsequently left the team.
          const previous = deferred ? { ...deferred.since, members: [] } : old?.item
          const settled = !deferred || deferred.outstanding.size === 0
          const transition = settled && previous && transitions([previous], [item]).length > 0
          if (isBaseline) {
            consumedUnread = Math.max(consumedUnread ?? 0, item.updated)
          } else if (transition) {
            // An unchanged unread bit can describe a *new* turn when native running was observed and
            // the new result has a newer version. Team-only activity around the same bit is not a new turn.
            const newRun = old.nativeRunning && item.updated > (consumedUnread ?? -1)
            const freshUnread = !old.item.unread && item.updated > (consumedUnread ?? -1)
            const echo = item.updated <= (this.manualMarks.get(item.key)?.version ?? -1)
            if (!echo && (consumedUnread === undefined || freshUnread || newRun)) events.push(item)
            consumedUnread = Math.max(consumedUnread ?? 0, item.updated)
            deferred = undefined
            nativeRunning = false
          }
          // Showing the bit when Slots are unknown (even if the UI falls back to "unread") isn't proof
          // of completion. Keep the working snapshot until known terminal evidence actually arrives.
        } else if (old && transitions([old.item], [item]).length > 0) {
          events.push(item)
        }
        next.set(item.key, { item, latestVersion: Math.max(old?.latestVersion ?? 0, item.updated), consumedUnread, nativeRunning, deferred })
      }
    }
    this.baseline = next

    const added = new Set(events.map(({ key }) => key))
    const alerts = (reset ? [] : snapshot.alerts).filter((a) => !added.has(a.key) && next.get(a.key)?.item.status === a.status)
    alerts.unshift(...events.map(({ key, status }) => ({ key, status })))
    alerts.sort((a, b) => Number(a.status === "unread") - Number(b.status === "unread") ||
      (next.get(b.key)?.item.updated ?? 0) - (next.get(a.key)?.item.updated ?? 0))
    const counts = new Map<string, number>()
    const limited = alerts.filter(({ key }) => {
      const device = next.get(key)!.item.deviceId
      const count = counts.get(device) ?? 0
      if (count >= MAX_ALERTS_PER_DEVICE) return false
      counts.set(device, count + 1)
      return true
    }).slice(0, MAX_ALERTS)
    if (generation !== snapshot.generation || limited.length !== snapshot.alerts.length || limited.some((a, i) => a !== snapshot.alerts[i])) {
      this.publish({ ...snapshot, generation, alerts: limited })
    }
  }
}

type ActionContext = {
  store: RadarStore
  generation: WorkbenchContextValue["tunnelManager"]
  knownItems: WeakSet<Item>
  sources: Map<string, Source>
  devices: WorkbenchContextValue["devices"]
  refresh: WorkbenchContextValue["refreshSessions"]
}

export function bindRadarActions(
  store: RadarStore,
  current: () => ActionContext | null,
  push: (href: string) => void,
): Omit<RadarController, "sources" | "items" | "prefs" | "alerts"> {
  const applyMark = (item: Item, read: boolean, sync: boolean) => {
    const live = current()
    if (!live?.knownItems.has(item)) return
    const watch = store.getSnapshot().prefs.watches.find((w) => w.key === item.key)
    if (!watch) return
    const source = live.sources.get(item.key)
    const token = store.mark(item.key, markPatch(watch, source, read))

    if (!sync || !source || source.status === "offline" || !live.generation) return
    void store.queueMark(item.key, async () => {
      const active = current()
      const source = active?.sources.get(item.key)
      const device = source && active?.devices.find((d) => d.id === source.deviceId && d.presence === "online")
      if (!source || source.status === "offline" || !device || !active?.generation) return
      if (!store.getSnapshot().prefs.watches.some(({ key }) => key === item.key)) return
      // Read-only shared, offline or legacy devices keep the local mark on failure.
      await active.generation.markSessionRead(device, source.sessionId, !read)
      try {
        await current()?.refresh()
      } finally {
        if (current()) store.acknowledgeMark(item.key, token)
      }
    })
  }
  return {
    follow(deviceId, sessionId) {
      const live = current()
      if (!live) return
      const id = radarKey(deviceId, sessionId)
      store.changePrefs((p) => {
        const present = p.watches.some((w) => w.key === id)
        if (!present && !live.sources.has(id)) return p
        return { ...p, watches: present ? p.watches.filter((w) => w.key !== id) : [...p.watches, { key: id }] }
      })
    },
    update(id, patch) { if (current()) store.update(id, patch) },
    configure(patch) { if (current()) store.changePrefs((p) => ({ ...p, ...patch, watches: p.watches })) },
    mark(item, read) { applyMark(item, read, true) },
    acknowledgeRead(deviceId, sessionId) {
      const key = radarKey(deviceId, sessionId)
      const source = current()?.sources.get(key)
      if (!source) return
      const { prefs, alerts } = store.getSnapshot()
      const watch = prefs.watches.find((w) => w.key === key)
      if (!watch) return
      // The workbench owns the native write. Only retire this version's local reminder.
      if (watch.forceUnread || source.unread || alerts.some((a) => a.key === key && a.status === "unread")) {
        store.mark(key, markPatch(watch, source, true))
      }
    },
    visit(item) {
      const live = current()
      if (!live?.knownItems.has(item)) return
      if (!store.getSnapshot().prefs.watches.some(({ key }) => key === item.key)) return
      const source = live.sources.get(item.key)
      const href = source && radarVisitHref(source)
      if (!href) return
      applyMark(item, true, false) // The conversation page owns native read-on-open.
      push(href)
    },
    dismiss(id) { if (current()) store.dismiss(id) },
  }
}

export function useRadarController(): RadarController {
  const wb = useWorkbench()
  const router = useRouter()
  const pathname = usePathname()
  const key = wb.ready ? radarStorageKey(wb.activeAccount, isDesktopApp(), wb.desktopState) : null
  const store = useMemo(() => new RadarStore(key), [key])
  const { prefs, subscriptions, alerts: pending, generation: alertGeneration } = useSyncExternalStore(store.subscribe, store.getSnapshot, serverSnapshot)
  const feed = useRadarFeed(subscriptions, prefs.swarm)
  const generation = key && wb.sessionSummariesReady ? wb.tunnelManager : null
  const sources = generation ? feed.sources : EMPTY_SOURCES
  const items = useMemo(() => key ? projectRadar(sources, prefs, feed.teams) : EMPTY_ITEMS, [key, sources, prefs, feed.teams])
  const observer = useMemo(() => projectRadar(sources, {
    ...prefs,
    // A successful manual mark-unread also echoes through the native summary without changing its timestamp.
    watches: prefs.watches.map(({ key, readAt }) => ({ key, readAt })),
  }, feed.teams), [sources, prefs, feed.teams])
  const itemsByKey = useMemo(() => new Map(items.map((item) => [item.key, item])), [items])
  const alerts = useMemo(() => generation && generation === alertGeneration ? pending.flatMap(({ key, status }) => {
    const item = itemsByKey.get(key)
    return item?.status === status ? [item] : []
  }) : EMPTY_ITEMS, [generation, alertGeneration, pending, itemsByKey])

  const latest = useRef<ActionContext | null>(null)
  // Do not trust callbacks from a retired account, even for a device/session id reused by the next account.
  useClientLayoutEffect(() => {
    const previous = latest.current
    const knownItems = previous?.store === store && previous.generation === generation ? previous.knownItems : new WeakSet<Item>()
    for (const item of items) knownItems.add(item)
    latest.current = { store, generation, knownItems, sources: new Map(sources.map((s) => [s.key, s])), devices: wb.devices, refresh: wb.refreshSessions }
  }, [store, generation, items, sources, wb.devices, wb.refreshSessions])
  useClientLayoutEffect(() => () => { latest.current = null }, [])
  useEffect(() => { store.observe(observer, sources, prefs.swarm, generation) }, [observer, sources, prefs.swarm, store, generation])

  const current = useCallback(() => (
    key && latest.current?.store === store && latest.current.generation === generation ? latest.current : null
  ), [key, generation, store])
  // bindRadarActions only builds callbacks; it does not read `current` during render.
  // eslint-disable-next-line react-hooks/refs
  const actions = useMemo(() => bindRadarActions(store, current, (href) => router.push(href)), [store, current, router])
  const { acknowledgeRead } = actions
  const opened = useRef<{ store: RadarStore; path: string } | null>(null)
  useEffect(() => {
    if (opened.current?.store === store && opened.current.path === pathname) return
    opened.current = null
    if (!pathname?.startsWith("/sessions/")) return
    const source = sources.find((s) => radarVisitHref(s) === pathname)
    if (!source || source.status === "offline") return
    opened.current = { store, path: pathname }
    acknowledgeRead(source.deviceId, source.sessionId)
  }, [store, sources, pathname, acknowledgeRead])
  return { sources, items, prefs, alerts, ...actions }
}
