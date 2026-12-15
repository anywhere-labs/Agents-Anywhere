import { Context } from '@deepseek-ai/cordis'
import { SessionId, type Session, type SessionHeaderMeta } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteQuery from '@deepseek-ai/dsh-session-query-sqlite'
import SessionProjection from '@deepseek-ai/dsh-session-projection'
import { createAssistantMessage, createUserMessage, createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import Gateway from '@deepseek-ai/dsh-api-gateway'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import { join } from 'node:path'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { readFile } from 'node:fs/promises'
import Include, { type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { load } from 'js-yaml'
import { mountRemoteAccess } from './gateway-host.js'

/** Bridge rendezvous files under the fixture home, which the fixture installs as the OS user home. */
export const bridgePath = (home: string, ...parts: string[]) => join(home, '.agents-anywhere', 'dsh-bridge', ...parts)

/** Points `os.userInfo().homedir` at `home` for the Host's fixed per-user paths; returns the restore. */
export function useHome(home: string): () => void {
  const original = os.userInfo
  os.userInfo = ((options?: never) => ({ ...original(options), homedir: home })) as typeof os.userInfo
  syncBuiltinESMExports()
  return () => { os.userInfo = original; syncBuiltinESMExports() }
}

/** Create a live Session via SessionData and register its close/detach teardown on `ctx`. */
export async function createLiveSession(
  ctx: Context,
  id: SessionId,
  meta?: SessionHeaderMeta,
): Promise<{ session: Session, close: () => Promise<void> }> {
  const data = await ctx.sessionData.create(id, meta)
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  const detach = ctx.sessions.enter(session)
  let closed = false
  const release = async () => {
    if (closed) return
    closed = true
    try { await data.close() } finally { detach() }
  }
  const dispose = ctx.effect(() => () => release(), `test-session:${id}`)
  try {
    ctx.sessions.announce(session)
  } catch (error) {
    await dispose()
    throw error
  }
  return { session, close: async () => { await dispose() } }
}

/** Create a Session, optionally populate and flush it to persistence, then close and detach it. */
export async function createColdSession(
  ctx: Context,
  id: SessionId,
  meta: SessionHeaderMeta | undefined,
  populate?: (session: Session) => void | Promise<void>,
  flush = true,
): Promise<Session> {
  const { session, close } = await createLiveSession(ctx, id, meta)
  try {
    await populate?.(session)
    if (flush) await ctx.sessions.flush(session)
  } finally {
    await close()
  }
  return session
}

/** Real SDK services, no model provider, no browser, and all files in a test-owned home. */
export async function nativeRuntime(home: string, beforeHost?: (ctx: Context) => Promise<void>, seedPrefix = '') {
  const ctx = new Context()
  ctx.effect(() => useHome(home))
  try {
    await ctx.plugin(SessionStore).await()
    await ctx.plugin(Reflect.get(JsonlPersistence, 'default') ?? JsonlPersistence, { root: join(home, 'native-sessions'), compression: 'none' }).await()
    // 0.2.3-alpha.4 routes Session creation, AgentLoop, and cold SessionQuery observations through ctx.sessionData.
    await ctx.plugin(PersistedSessionDataService).await()
    // 0.2.3 SessionQuery injects sessionProjections; without it the query and the Host never start.
    await ctx.plugin(SessionProjection).await()
    const query = ctx.plugin(SqliteQuery, { path: ':memory:', openAt: 'never' })
    await query.await()
    await ctx.plugin(Storage).await()
    await ctx.plugin(StorageJson, { root: join(home, 'storage') }).await()
    await ctx.plugin(StorageDomain, { backend: 'json' }).await()
    await ctx.plugin(WorkspaceRegistry).await()
    const { session } = await createLiveSession(ctx, SessionId(`${seedPrefix}native-main`), { cwd: home })
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '读取当前目录' }] }), { surfaceOp: 'append' })
    session.append('session/title', { title: '官方原生会话', source: { kind: 'user' }, messageSeqs: [] })
    const callId = ToolCallId('native-bash')
    session.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
      source: { provider: 'test', model: 'test' },
      content: [{ type: 'reasoning', text: '先查看目录' }, { type: 'text', text: '我来读取。' }, { type: 'tool-call', id: callId, name: 'bash', arguments: '{"command":"pwd"}' }],
    }) }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'bash', arguments: '{"command":"pwd"}' })
    session.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId, content: [{ type: 'text', text: '/test-workspace' }], isError: false }) }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessions.flush(session)
    await createLiveSession(ctx, SessionId(`${seedPrefix}empty-native`), { cwd: home })

    await createColdSession(ctx, SessionId(`${seedPrefix}persisted-only`), { cwd: home, createdAt: 1 }, cold => {
      cold.append('turn/start', { turn: 1 })
      for (let i = 0; i < 1005; i++) {
        cold.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `历史 ${i}` }] }), { surfaceOp: 'append' })
      }
      cold.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    })
    await ctx.plugin(TypertRegistry).await()
    await mountRemoteAccess(ctx)
    await ctx.plugin(Gateway).await()
    await beforeHost?.(ctx)
    const host = await import('../../lib/index.js')
    const config = { dshHome: home, stateRoot: join(home, 'account'), connectorSourceDir: home }
    // Exercise the distributed patch through the official Loader when the writable Host is composed.
    const patches = load(await readFile(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')) as PatchOptions[]
    for (const patch of patches) for (const entry of patch.insert ?? []) {
      // Resolve the workspace package to the same exported artifact a package install provides.
      if (entry.name === '@agents-anywhere/dsh-bridge-next') entry.name = new URL('../../lib/index.js', import.meta.url).href
    }
    const plugin = ctx.get('loader')
      ? ctx.plugin(Include, { path: join(home, 'test-host.cordis.yml'), initial: [], patches: [
        ...patches, { id: 'agents-anywhere-bridge-next', config },
      ] }) : ctx.plugin(host, config)
    await plugin.await()
    if (ctx.get('loader')) await ctx.loader.await()
    return { ctx, plugin, session, query }
  } catch (error) { await ctx.fiber.dispose(); throw error }
}
