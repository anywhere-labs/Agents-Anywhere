import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionPromptRequest } from '@deepseek-ai/dsh-api-session-controller'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot, SessionRecord } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-storage-domain'
import type {} from '@deepseek-ai/dsh-permission-presets'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { canonicalJson, digest, sessionId, userMessageId } from './identity.js'
import { BridgeError, CreationNotStartedError, publicError } from './errors.js'
import { ClientPresence, isHiddenOrigin } from './visibility.js'
import { NativeSessionSource } from './sessions/source.js'
import { record } from './types.js'
import { UserApprovals } from './approvals.js'
import { UserQuestions } from './questions.js'
import { RuntimeDiagnostics } from './diagnostics.js'
import { RuntimeCatalogs } from './catalogs.js'
import { RuntimeConfiguration } from './configuration.js'
import { RuntimeCommands } from './commands.js'
import { RuntimePlanning } from './planning.js'
import type { Selections } from './selections.js'
import { capabilities } from './capabilities.js'
import { CreationIntents } from './creation-intents.js'
import { PublishedSessions } from './published-sessions.js'
import { continuationRequestId, latestTurnOutcome, turnOutcomeNoticeId, type TurnOutcome } from './turn-outcome.js'
import { RuntimeAttachments, attachmentFingerprint, attachmentReferences, type AttachmentSnapshot, type StagedAttachment } from './attachments.js'
declare module '@deepseek-ai/cordis' {
  interface Events { 'llm/adapters-updated'(): void }
}

export type NativeChange = { type: 'stream', id: string, turn: number, step: number, chunk: StreamChunk, time: number, throughSeq: number }
  | { type: 'event', id: string, event: SessionEvent }
  /** `disposed`: the session left memory, which is also how a deletion in DSH shows. */
  | { type: 'session', id: string, disposed?: boolean } | { type: 'status', id: string }
  // `resume` recalibrates from the session's committed checkpoint when it still matches.
  | { type: 'refresh', id: string, interrupted?: boolean, resume?: boolean }
  | { type: 'question', id: string } | { type: 'approval', id: string } | { type: 'capabilities' }
  | { type: 'visibility' } | { type: 'catalogs', catalogType: 'model' | 'permission' } | { type: 'commands' }
export interface NativeWorkspace { id: string, title: string, path: string, sessionIds: string[] }

export const MAX_RETAINED_FACTS = 128

/** Configuration facts a session state read needs, without retaining the event log. */
export interface SessionFacts {
  configuration: Awaited<ReturnType<RuntimeConfiguration['state']>>
  lastTurnEndKind: string | undefined
  /** The latest finished turn's failure or missing reply, while no turn has started since. */
  turnOutcome: TurnOutcome | undefined
}

/** Last terminal turn outcome, which decides a cold session's status. */
export function lastTurnEndKind(events: readonly SessionEvent[]): string | undefined {
  const last = events.findLast(event => event.type === 'turn/end')
  return last?.type === 'turn/end' ? last.data.reason.kind : undefined
}

/** Whether DSH already admitted the prompt with this request identity. */
function admitted(events: readonly SessionEvent[], requestId: string): boolean {
  const matches = (message: { id: string, source: unknown }) => message.id === requestId || record(message.source).rpcId === requestId
  return events.some(event => event.type === 'user/message' ? matches(event.data)
    : event.type === 'agent/inbox/spliced' && event.data.inserted.some(matches))
}

/** All native interpretation stays in the Host; observers never await transport work. */
export class NativeRuntime {
  readonly presence: ClientPresence
  readonly questions: UserQuestions
  readonly approvals: UserApprovals
  private listeners = new Set<(change: NativeChange) => void>()
  readonly source: NativeSessionSource
  readonly catalogs: RuntimeCatalogs
  readonly configuration: RuntimeConfiguration
  readonly planning: RuntimePlanning
  readonly commands: RuntimeCommands
  private writes = new Map<string, Promise<unknown>>()
  private closed = false
  private creations: CreationIntents
  /** What this Host published per namespace, kept across restarts to notice deletions in DSH. */
  readonly published: PublishedSessions
  readonly attachments: RuntimeAttachments
  private readonly facts = new Map<string, { revision: string, value: SessionFacts }>()

  constructor(readonly ctx: Context, creationDirectory: string,
    readonly diagnostics = new RuntimeDiagnostics(),
    legacyAttachmentStaging?: string) {
    this.creations = new CreationIntents(creationDirectory)
    this.published = new PublishedSessions(join(dirname(creationDirectory), 'published-sessions.json'),
      error => this.diagnostics.log('warn', 'published_sessions.unreadable', {}, error))
    this.attachments = new RuntimeAttachments(join(dirname(creationDirectory), 'attachments'), legacyAttachmentStaging)
    this.catalogs = new RuntimeCatalogs(ctx, () => this.emit({ type: 'catalogs', catalogType: 'model' }))
    this.configuration = new RuntimeConfiguration(ctx)
    this.planning = new RuntimePlanning(ctx, this.configuration)
    this.source = new NativeSessionSource(ctx, diagnostics)
    this.commands = new RuntimeCommands(ctx, this.configuration, this.source, () => this.emit({ type: 'commands' }))
    ctx.on('llm/adapters-updated', () => this.catalogs.invalidate(), { global: true })
    ctx.on('permission-presets/catalog-changed', () => this.emit({ type: 'catalogs', catalogType: 'permission' }), { global: true })
    for (const key of ['sessionController', 'permissionPresets', 'commands', 'agentPresets', 'attachments', 'fileUploads'] as const) {
      ctx.inject([key], child => {
        if (key === 'commands' || key === 'sessionController') this.commands.invalidate()
        this.emit({ type: 'capabilities' })
        child.effect(() => () => {
          if (key === 'commands' || key === 'sessionController') this.commands.invalidate()
          this.emit({ type: 'capabilities' })
        }, 'runtime.configuration-capabilities')
      })
    }
    this.presence = new ClientPresence(() => {})
    this.approvals = new UserApprovals(ctx, id => this.visible(id), id => this.emit(id ? { type: 'approval', id } : { type: 'capabilities' }), this.diagnostics)
    this.questions = new UserQuestions(ctx, id => this.visible(id), id => this.emit(id ? { type: 'question', id } : { type: 'capabilities' }), this.diagnostics)
    ctx.on('session/created', session => {
      if (isHiddenOrigin(session.header.origin)) return
      this.source.observe(session)
      this.emit({ type: 'session', id: session.id })
    }, { global: true })
    ctx.on('session/event', (session, event) => {
      if (isHiddenOrigin(session.header.origin)) return
      this.source.observe(session, event)
      this.questions.observe(session.id, event)
      this.approvals.observe(session.id, event)
      this.emit({ type: 'event', id: session.id, event })
    }, { global: true })
    ctx.on('session/disposed', session => {
      if (isHiddenOrigin(session.header.origin)) return
      this.source.release(session.id)
      this.emit({ type: 'session', id: session.id, disposed: true })
    }, { global: true })
    const attempts = new Map<string, { attemptId: string, turn: number, step: number }>()
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      if (isHiddenOrigin(agent.session.header.origin)) return
      if (frame.type === 'start') attempts.set(agent.id, frame)
      else {
        const attempt = attempts.get(agent.id)
        if (attempt?.attemptId !== frame.attemptId) return
        if (frame.type === 'chunk') this.emit({ type: 'stream', id: agent.id,
          turn: attempt.turn, step: attempt.step, chunk: frame.chunk, time: frame.time, throughSeq: Number(agent.session.seq) - 1 })
        else {
          attempts.delete(agent.id)
          if (frame.outcome.kind === 'abandoned') this.emit({ type: 'refresh', id: agent.id, interrupted: true })
        }
      }
    }, { global: true })
    ctx.on('agent/status', ({ agent }) => {
      if (isHiddenOrigin(agent.session.header.origin)) return
      this.emit({ type: 'status', id: agent.id })
    }, { global: true })
    ctx.on('domain/changed', change => {
      if (change.domain !== 'workspace') return
      if (change.table === '' && change.operation === 'put') {
        const ids = record(change.value).archivedSessionIds
        if (Array.isArray(ids)) {
          const next = new Set(ids.filter((id): id is string => typeof id === 'string'))
          if (next.size !== this.source.archived.size || [...next].some(id => !this.source.archived.has(id))) {
            this.source.archived = next
            this.emit({ type: 'visibility' })
          }
        }
      }
    })
  }

  watch(callback: (change: NativeChange) => void): () => void {
    this.listeners.add(callback)
    return () => this.listeners.delete(callback)
  }
  refresh(id: string): void {
    this.source.retry(id); this.emit({ type: 'refresh', id })
  }
  private emit(change: NativeChange): void {
    for (const listener of this.listeners) {
      try { listener(change) } catch { /* Feed owns its error/recovery channel. */ }
    }
  }
  workspaces(): NativeWorkspace[] {
    return this.ctx.workspaceRegistry.list().map(w => ({ id: w.id, title: w.title, path: w.path, sessionIds: [...w.sessionIds] }))
  }
  status(id: SessionId): 'idle' | 'running' | undefined { return this.ctx.get('agents')?.get(id)?.status }
  async capabilities(platformId?: string, id?: SessionId) {
    let model = false
    let catalog: Awaited<ReturnType<RuntimeCatalogs['models']>> | undefined
    if (this.configuration.canSelectModel) {
      try { catalog = await this.catalogs.models(); model = catalog.metadata.routableProviders.length > 0 }
      catch (error) { this.diagnostics.log('error', 'capabilities.model_catalog_failed', {}, error) }
    }
    // This capability covers the model selector, including switching to another
    // model. Each model's reasoningItems describes its own effort support.
    const effort = Boolean(catalog?.models.some(item => item.enabled && item.reasoningItems.some(option => option.enabled)))
    const result = capabilities(platformId, Boolean(this.ctx.get('sessionController')), this.questions.available,
      { model, effort, approval: this.approvals.available, attachments: Boolean(this.ctx.get('attachments')), files: Boolean(this.ctx.get('fileUploads')),
        permission: this.configuration.canSelectPermission && (!id || !this.ctx.get('agents')?.get(id) || Boolean(this.ctx.get('commands')!.find(this.ctx.get('agents')!.get(id)!, 'permission'))),
        commands: await this.commands.capability(id) })
    // The Bridge reports native facts; only a Connector with the unified
    // Planning application may advertise the end-to-end capability.
    const planning = Boolean(this.planning.service())
    Object.assign(result.capabilities.find(item => item.capabilityId === 'session.planning')!, { capabilityId: 'session.planning', scope: platformId ? 'session' : 'runtime',
      ...(platformId ? { sessionId: platformId } : {}), runtime: 'dsh', version: '1', supported: false,
      available: false, allowed: true, metadata: { nativePlanningAvailable: planning, contentStreaming: 'native_delta' } })
    return { ...result, metadata: { ...result.metadata,
      ...(catalog ? { modelCatalogFailures: catalog.metadata.failures } : {}) } }
  }
  candidates(): string[] { return this.source.candidates() }
  async inventory(signal?: AbortSignal, visit?: (entry: SessionRecord) => Promise<void>): Promise<SessionRecord[]> {
    await this.source.initialize(signal)
    const result: SessionRecord[] = []
    // Concurrent detail reads may refresh the source map while visibility awaits I/O.
    // Capture this inventory once so pagination cannot repeat reinserted records.
    const entries = [...this.source.records.values()]
    const loaded = (entry: SessionRecord) => this.ctx.sessions.get(entry.header.id as SessionId) !== undefined
    // Sessions loaded in DSH (open or running) first: their baselines unblock live updates soonest.
    for (const entry of [...entries.filter(loaded), ...entries.filter(entry => !loaded(entry))]) {
      signal?.throwIfAborted()
      if (await this.visible(entry.header.id)) {
        result.push(entry)
        await visit?.(entry)
      }
    }
    this.diagnostics.log('info', 'inventory.completed', { candidates: this.source.records.size, visible: result.length, archived: this.source.archived.size })
    return result
  }
  visible(id: string): Promise<boolean> { return this.source.visible(id) }
  /** Resolve the startup inventory once; native events maintain it afterwards. */
  async ensureKnown(id: string, signal?: AbortSignal): Promise<void> {
    if (this.source.records.has(id) || this.ctx.sessions.get(id as SessionId) !== undefined) return
    await this.source.initialize(signal)
  }
  get retainedFactCount(): number { return this.facts.size }

  /**
   * Read the configuration facts of one session.
   *
   * Replaying a large session log is expensive and owned by DSH, so facts derived
   * from an unchanged log are reused. The key is the log identity, never wall time,
   * and nothing but the derived facts is retained.
   */
  async stateFacts(id: SessionId, snapshot?: SessionLogSnapshot & { bridgeRevision?: string }): Promise<SessionFacts> {
    const revision = snapshot?.bridgeRevision ?? await this.source.freshRevisionOf(id)
    if (revision !== undefined) {
      const cached = this.facts.get(id)
      if (cached !== undefined && cached.revision === revision) {
        this.facts.delete(id)
        this.facts.set(id, cached)
        return cached.value
      }
    }
    const live = this.ctx.sessions.get(id)
    const log = snapshot ?? (live !== undefined ? undefined : await this.source.readLog(id))
    const configuration = await this.configuration.state(id, log)
    const events = live?.snapshotEvents() ?? log!.events
    const value: SessionFacts = {
      configuration,
      lastTurnEndKind: lastTurnEndKind(events),
      turnOutcome: latestTurnOutcome(events),
    }
    const actualRevision = log && 'bridgeRevision' in log && typeof log.bridgeRevision === 'string' ? log.bridgeRevision : revision
    if (actualRevision !== undefined) {
      this.facts.delete(id)
      this.facts.set(id, { revision: actualRevision, value })
      while (this.facts.size > MAX_RETAINED_FACTS) {
        const oldest = this.facts.keys().next().value
        if (oldest === undefined) break
        this.facts.delete(oldest)
      }
    }
    return value
  }
  async read(id: SessionId): Promise<AttachmentSnapshot> {
    await this.source.requireAvailable(id)
    let snapshot: AttachmentSnapshot
    try {
      snapshot = await this.diagnostics.measure('session.read', { sessionId: id }, async () => ({
        ...await this.source.readLog(id), attachmentReceipts: await this.attachments.readReceipts(id),
      }))
    } catch (error) {
      if (!(error instanceof Error && error.name === 'AbortError')) this.source.markReadFailed(id)
      throw error
    }
    await this.source.requireAvailable(id)
    return snapshot
  }

  async send(id: SessionId, text: string, requestId: string, cwd?: string, create = false,
    selections: Selections = {}, agentPreset?: string, signal = new AbortController().signal,
    images: readonly StagedAttachment[] = [], platformId?: string, planningIntent = false): Promise<void> {
    if ((!text.trim() && !images.length && !planningIntent) || text.length > 1_000_000 || !requestId || requestId.length > 512) {
      throw new BridgeError('INVALID_PARAMS', 'A text message and stable client message ID are required.')
    }
    await this.write(id, signal, async () => {
      await this.source.initialize(signal)
      if (!create || this.source.archived.has(id)) await this.source.requireAvailable(id)
      const live = this.ctx.get('agents')?.get(id)
      const exists = live || !create || this.source.records.has(id)
      const log = live ? { session: live.session.header, events: live.session.snapshotEvents() }
        : exists ? await this.source.readLog(id) : undefined
      if (create && log && (isHiddenOrigin(log.session.origin) || this.source.archived.has(id))) throw new BridgeError('SESSION_NOT_FOUND', 'The session is not visible in DSH.')
      if (!create && !await this.visible(id)) throw new BridgeError('SESSION_NOT_FOUND', 'The session is not visible in DSH.')
      const messageId = userMessageId(id, requestId)
      const receipt = (await this.attachments.readReceipts(id))[messageId]
      if (receipt && (receipt.fingerprint !== attachmentFingerprint(text, images) || receipt.platformId !== platformId)) {
        throw new BridgeError('INVALID_PARAMS', 'This message ID was already used with different attachments.')
      }
      let path: string | undefined
      let fingerprint: string | undefined
      const intent = create ? await this.creations.read(id) : null
      if (create) {
        if (!cwd || !isAbsolute(cwd)) throw new BridgeError('INVALID_PARAMS', 'Choose an absolute workspace directory.')
        try {
          path = await realpath(cwd)
          if (!(await stat(path)).isDirectory()) throw new Error('not a directory')
        } catch { throw new BridgeError('INVALID_PARAMS', 'The workspace must be an accessible directory on the DSH device.') }
        fingerprint = digest(canonicalJson({ requestId, content: text, planningIntent, cwd: path, agentPreset: agentPreset ?? null,
          model: selections.model ?? null, permission: selections.permission ?? null,
          ...(images.length ? { attachments: attachmentReferences(images).map(image => ({ ...image })) } : {}) }))
        if (intent && (intent.requestId !== requestId || intent.fingerprint !== fingerprint)) {
          throw new BridgeError('INVALID_PARAMS', 'This session was created with different initialization parameters.')
        }
        if (log && log.session.cwd !== path) throw new BridgeError('INVALID_PARAMS', 'The session already uses a different workspace.')
      }
      // Admission is durable before the loop records user/message. Retrying never resets configuration.
      const accepted = log !== undefined && admitted(log.events, messageId)
      if (accepted) {
        if (images.length && !receipt) throw new BridgeError('INVALID_PARAMS', 'This message ID was already accepted without attachments.')
        return
      }
      const store = this.ctx.get('attachments')
      if (images.length && (!store || !platformId)) throw new BridgeError('UNSUPPORTED_OPERATION', 'DSH attachments are unavailable.')
      let preset: string | undefined
      try {
        await this.configuration.validate(selections, create)
        if (create) preset = await this.configuration.validatePreset(agentPreset)
      } catch (error) {
        if (create && !log && !intent && error instanceof BridgeError) throw new CreationNotStartedError(error)
        throw error
      }
      if (create) {
        if (log?.events.some(event => event.type === 'turn/start')) throw new BridgeError('INVALID_PARAMS', 'This session has already started. Continue it with a new message.')
        if (!intent) await this.creations.write(id, { requestId, fingerprint: fingerprint! })
        await this.configuration.controller().create({ sessionId: id, cwd: path!, agentPreset: preset! })
        const workspace = await this.ctx.workspaceRegistry.create(path!)
        await workspace.attachSession(id)
      }
      const agent = await this.configuration.agent(id)
      await this.configuration.apply(agent, selections, create, signal)
      if (planningIntent) {
        await this.planning.set(id, true)
        if (!text.trim() && !images.length) return
      }
      if (this.source.archived.has(id)) await this.source.requireAvailable(id)
      if (this.closed || (!create && !await this.visible(id))) throw new BridgeError('SESSION_NOT_FOUND', 'The session is no longer visible in DSH.')
      const imageParts = images.length ? await this.attachments.prepare(images, store!, signal,
        this.ctx.get('fileUploads') ? { service: this.ctx.get('fileUploads')!, sessionId: id } : undefined) : []
      if (images.length && !receipt) await this.attachments.remember(id, messageId, {
        platformId: platformId!, fingerprint: attachmentFingerprint(text, images), attachments: attachmentReferences(images),
      })
      await this.configuration.controller().prompt({ sessionId: id, requestId: messageId as SessionPromptRequest['requestId'],
        mode: 'queue', content: [...(text ? [{ type: 'text' as const, text }] : []), ...imageParts] }, signal)
      await this.ctx.sessions.flush(agent.session)
    })
  }

  /**
   * Whether DSH would continue the failed turn closed at `endSeq` with an empty
   * prompt. DSH 0.2.2-rc.3 reports that turn as its `conversationContinuation`
   * projection; older DSH has none, so its failed turns never offer to continue.
   */
  async continuable(id: SessionId, endSeq: number, signal = new AbortController().signal): Promise<boolean> {
    const controller = this.ctx.get('sessionController')
    if (typeof controller?.projections !== 'function') return false
    try {
      const value = await controller.projections({ sessionId: id }, signal)
      return value?.kind === 'sequenced' && value.values.conversationContinuation === endSeq
    } catch (error) {
      this.diagnostics.log('warn', 'session.continuation_unavailable', { sessionId: id }, error)
      return false
    }
  }

  /**
   * Continue the failed turn behind an error card with DSH's empty prompt. Only
   * the latest turn's card qualifies and DSH still decides whether its failure
   * can continue; the request identity makes a repeated response a no-op.
   */
  async continueTurn(namespace: string, id: SessionId, noticeId: string, signal: AbortSignal) {
    const platformId = sessionId(namespace, id)
    const unavailable = { ok: false, code: 'dsh_continue_unavailable', message: '这一轮已无法继续生成，请重新发送消息。' }
    try {
      return await this.write(id, signal, async () => {
        if (!await this.visible(id)) throw new BridgeError('SESSION_NOT_FOUND', 'The session is not visible in DSH.')
        const events = this.ctx.sessions.get(id)?.snapshotEvents() ?? (await this.source.readLog(id)).events
        const end = events.findLast(event => event.type === 'turn/end' && turnOutcomeNoticeId(platformId, Number(event.seq)) === noticeId)
        if (!end) return unavailable
        const endSeq = Number(end.seq)
        const requestId = continuationRequestId(id, endSeq)
        const accepted = { ok: true, result: { resolved: true, noticeId, sessionId: platformId } }
        if (admitted(events, requestId)) return accepted
        const outcome = latestTurnOutcome(events)
        if (outcome?.kind !== 'failed' || outcome.endSeq !== endSeq) return unavailable
        const agent = await this.configuration.agent(id)
        try {
          await this.configuration.controller().prompt({ sessionId: id, requestId: requestId as SessionPromptRequest['requestId'],
            mode: 'queue', content: [] }, signal)
        } catch (error) {
          // DSH refuses once the failure can no longer continue or other input is waiting.
          if (record(error).isDSHRemoteError === true && record(error).code === 'session/agent-busy') return unavailable
          throw error
        }
        await this.ctx.sessions.flush(agent.session)
        return accepted
      })
    } catch (error) {
      const failure = publicError(error)
      return { ok: false, code: failure.code, message: failure.message }
    }
  }

  async updateSelections(id: SessionId, selections: Selections, signal: AbortSignal) {
    return this.write(id, signal, async () => {
      await this.source.initialize(signal)
      await this.source.requireAvailable(id)
      await this.configuration.validate(selections)
      const agent = await this.configuration.agent(id)
      try { await this.configuration.apply(agent, selections, false, signal) }
      finally { this.emit({ type: 'status', id }) }
      return this.configuration.state(id)
    })
  }

  /** Hold admission only; no operation waits for an Agent turn to finish. */
  private async write<T>(id: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(id) ?? Promise.resolve()
    const task = previous.catch(() => undefined).then(() => {
      signal.throwIfAborted()
      if (this.closed) throw new BridgeError('DSH_SERVICE_UNAVAILABLE', 'DSH bridge is closing.', true)
      return operation()
    })
    this.writes.set(id, task)
    try { return await task } finally { if (this.writes.get(id) === task) this.writes.delete(id) }
  }
  async interrupt(id: SessionId): Promise<void> {
    await this.source.requireAvailable(id)
    this.ctx.get('agents')?.get(id)?.cancel({ kind: 'user' })
  }
  async close(): Promise<void> {
    this.closed = true
    this.presence.close()
    this.source.close()
    this.commands.close()
    await this.questions.close()
    await this.approvals.close()
    this.listeners.clear()
    await Promise.allSettled([...this.writes.values()])
    this.facts.clear()
  }
}
