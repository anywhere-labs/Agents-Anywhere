import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import { createProjection, projectHistory, replayHistory } from '../../src/host/dsh-runtime/history.js'
import { contentHash, sessionId, itemId } from '../../src/host/dsh-runtime/identity.js'
import { RuntimeRouter } from '../../src/host/dsh-runtime/router.js'
import { RuntimeConfiguration } from '../../src/host/dsh-runtime/configuration.js'
import { isHiddenOrigin, sessionVisible } from '../../src/host/dsh-runtime/visibility.js'
import { visibleReasoningEfforts } from '../../src/host/dsh-runtime/catalogs.js'
import { decodeModelSelection, decodePermissionSelection, modelSelectionId, permissionSelectionId } from '../../src/host/dsh-runtime/selections.js'
import { readFile } from 'node:fs/promises'
import { createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'

function log(events: { type: string, data: unknown }[]): SessionLogSnapshot {
  return { session: { id: 'native', version: 0, createdAt: 0, isSeeded: false }, inheritedEventCount: 0,
    events: events.map((event, seq) => ({ ...event, seq, time: 1000 + seq })) } as SessionLogSnapshot
}
const start = [{ type: 'turn/start', data: { turn: 1 } }, { type: 'step/start', data: { turn: 1, step: 1 } }]
const call = { type: 'tool-call', id: 'call-1', name: 'bash', arguments: '{"command":"pwd"}' }
const assistant = (content: unknown[], interrupted = false) => ({ type: 'assistant/message', data: {
  turn: 1, step: 1, interrupted, message: { id: 'assistant', role: 'assistant',
    source: { kind: 'model', provider: 'test', model: 'test', replayState: { secret: 'never expose' } }, content },
} })

test('live and cold history normalize lone surrogates before hashing without changing native events', () => {
  const text = '中文 👇 \udc47 \ud83d end'
  const expected = '中文 👇 � � end'
  const result = createToolResultMessage({ callId: ToolCallId(call.id),
    content: [{ type: 'text', text }], isError: false })
  const snapshot = log([...start, assistant([call]),
    { type: 'tool/result', data: { turn: 1, step: 1, message: result } },
    assistant([{ type: 'text', text }]),
  ])
  const original = JSON.stringify(snapshot)
  const projection = createProjection('native', 'platform', true)
  for (const event of snapshot.events) {
    projection.apply(event)
    for (const item of projection.drain().items) {
      assert.equal(item.contentHash, contentHash(item))
    }
  }
  const items = projection.snapshot()
  const tool = items.find(item => item.type === 'tool')!
  assert.equal(tool.content.output, expected)
  assert.deepEqual(tool.content.result, [{ type: 'text', text: expected }])
  assert.equal(items.find(item => item.type === 'message')?.content.text, expected)
  assert.deepEqual(items, projectHistory(snapshot, 'platform'))
  assert.equal(JSON.stringify(snapshot), original)
})

test('normalizing a partial streaming surrogate does not corrupt the completed emoji', () => {
  const snapshot = log([...start,
    { type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '\ud83d' } } },
    { type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text: '\udc47' } } },
    assistant([{ type: 'text', text: '👇' }]),
  ])
  const projection = createProjection('native', 'platform')
  for (const event of snapshot.events.slice(0, 3)) projection.apply(event)
  const partial = projection.drain().items.find(item => item.type === 'message')!
  assert.equal(partial.content.text, '�')
  projection.apply(snapshot.events[3]!)
  const complete = projection.drain().items.find(item => item.type === 'message')!
  assert.equal(complete.id, partial.id)
  assert.equal(complete.content.text, '👇')
  for (const event of snapshot.events.slice(4)) projection.apply(event)
  assert.deepEqual(projection.snapshot(), projectHistory(snapshot, 'platform'))
})

test('rc.7 tool messages preserve call identity, all result blocks, empty output and failures in live and cold history', () => {
  for (const content of [[], [{ type: 'text' as const, text: 'first' }, { type: 'text' as const, text: 'second' }]]) {
    for (const isError of [false, true]) {
      const message = createToolResultMessage({ callId: ToolCallId(call.id), content, isError })
      const snapshot = log([...start, assistant([call]),
        { type: 'tool/result', data: { turn: 1, step: 1, message } }])
      const p = createProjection('native', 'platform')
      for (const event of snapshot.events.slice(0, -1)) p.apply(event)
      const pending = p.drain().items.find(item => item.type === 'tool')!
      p.apply(snapshot.events.at(-1)!)
      const completed = p.drain().items.find(item => item.type === 'tool')!
      assert.equal(completed.id, pending.id)
      assert.equal(completed.status, isError ? 'failed' : 'done')
      assert.equal(completed.content.output, content.map(block => block.text).join('\n'))
      assert.deepEqual(completed.content.result, content)
      assert.equal(p.snapshot().filter(item => item.type === 'tool').length, 1)
      assert.deepEqual(p.snapshot(), projectHistory(snapshot, 'platform'))
    }
  }
})

test('rc.7 PTC sub-calls preserve running state, parent links and structured errors', () => {
  const data = { rootCallId: 'root', parentCallId: 'parent', subCallId: 'parent:ptc:1', name: 'bash', arguments: { command: 'pwd' } }
  const error = { name: 'ToolError', code: 'DENIED', reason: 'restricted' }
  const snapshot = log([...start,
    { type: 'tool/ptc-dispatch-start', data },
    { type: 'tool/ptc-dispatch', data: { ...data, isError: true, content: [{ type: 'text', text: 'denied' }], error } },
  ])
  const p = createProjection('native', 'platform')
  for (const event of snapshot.events.slice(0, -1)) p.apply(event)
  const pending = p.drain().items.find(item => item.type === 'tool')!
  assert.equal(pending.status, 'running')
  p.apply(snapshot.events.at(-1)!)
  const completed = p.drain().items.find(item => item.type === 'tool')!
  assert.equal(completed.id, pending.id)
  assert.equal(completed.status, 'failed')
  assert.equal(completed.content.output, 'denied')
  assert.equal(completed.content.parentItemId, itemId('native', 'tool', 'parent'))
  assert.equal(completed.content.rootCallId, 'root')
  assert.deepEqual(completed.content.error, error)
  assert.deepEqual(p.snapshot(), projectHistory(snapshot, 'platform'))
})

test('folds tool blocks, calls and user-role results into one canonical tool item', () => {
  const snapshot = log([...start,
    { type: 'user/message', data: { id: 'user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] } },
    { type: 'user/message', data: { id: 'injection', role: 'user', source: { kind: 'plugin', plugin: 'context' }, content: [{ type: 'text', text: 'context' }] } },
    assistant([call]),
    { type: 'tool/call', data: { turn: 1, step: 1, callId: call.id, name: call.name, arguments: call.arguments } },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { id: 'result', role: 'user', source: { kind: 'tool', callId: call.id },
      content: [{ type: 'tool-result', toolCallId: call.id, content: [{ type: 'text', text: '/workspace' }], isError: false }] } } },
  ])
  const items = projectHistory(snapshot, 'platform')
  const tools = items.filter(item => item.type === 'tool')
  assert.equal(tools.length, 1)
  assert.equal(tools[0]?.status, 'done')
  assert.equal(tools[0]?.content.kind, 'command')
  assert.equal(tools[0]?.content.command, 'pwd')
  assert.equal(tools[0]?.content.output, '/workspace')
  assert.equal(items.filter(item => item.role === 'user').length, 1)
  assert.ok(!items.some(item => item.content.text === 'context'))
  assert.ok(!JSON.stringify(items).includes('never expose'))
  for (const item of items) assert.equal(item.contentHash, contentHash(item))
})

test('partial reasoning/text and completed output reuse IDs and ordering without duplicate messages', () => {
  const events = [...start,
    { type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'reasoning-delta', index: 0, text: '思考' } } },
    { type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'text-delta', index: 1, text: '你' } } },
  ]
  const partial = projectHistory(log(events), 'platform')
  const complete = projectHistory(log([...events, assistant([{ type: 'reasoning', text: '思考完成' }, { type: 'text', text: '你好' }])]), 'platform')
  const before = partial.find(item => item.content.text === '你')!
  const after = complete.find(item => item.content.text === '你好')!
  assert.equal(before.id, after.id)
  assert.equal(before.orderSeq, after.orderSeq)
  assert.equal(before.status, 'running')
  assert.equal(after.status, 'done')
  assert.equal(complete.filter(item => item.type === 'message').length, 1)
  assert.equal(complete.find(item => item.content.kind === 'reasoning')?.status, 'done')
})

test('preserves nested CodeMode calls, structured contextual edits and historical approvals', () => {
  const events = [...start, assistant([{ type: 'tool-call', id: 'root', name: 'run_code', arguments: '{}' }]),
    { type: 'tool/code-dispatch-start', data: { rootCallId: 'root', parentCallId: 'root', subCallId: 'root:code:1', name: 'web_search', arguments: { query: 'test' } } },
    { type: 'tool/code-dispatch', data: { rootCallId: 'root', parentCallId: 'root', subCallId: 'root:code:1', name: 'web_search', arguments: { query: 'test' }, isError: false, content: [{ type: 'text', text: 'result' }] } },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'edit', name: 'edit', arguments: '{}' } },
    { type: 'tool/result', data: { turn: 1, step: 1, message: { content: [{ type: 'tool-result', toolCallId: 'edit', content: [], isError: false }] }, meta: { diffs: [{ path: '/tmp/a', oldText: 'before', newText: 'after' }] } } },
    { type: 'approval/asked', data: { id: 'approval', toolName: 'edit', callId: 'edit' } },
    { type: 'approval/decided', data: { id: 'approval', outcome: 'allowed-once' } },
  ]
  const items = projectHistory(log(events), 'platform')
  const nested = items.find(item => item.content.callId === 'root:code:1')!
  assert.equal(nested.status, 'done')
  assert.equal(nested.content.kind, 'web_search')
  assert.equal(nested.content.parentItemId, itemId('native', 'tool', 'root'))
  const edit = items.find(item => item.content.callId === 'edit' && item.content.kind === 'file_change')!
  assert.deepEqual(edit.content.changes, [{ path: '/tmp/a', kind: 'update', diff: '-before\n+after', contextual: true }])
  const approvals = items.filter(item => item.content.kind === 'permission')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0]?.content.readOnly, true)
  assert.equal(approvals[0]?.content.outcome, 'allowed-once')
})

function writeLog(content: string, outcome = 'Created', diffs: unknown[] = [], failed = false) {
  return log([...start,
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'write', name: 'write', arguments: JSON.stringify({ file_path: '/workspace/index.html', content }) } },
    { type: 'tool/result', data: { turn: 1, step: 1, meta: { diffs }, message: {
      content: [{ type: 'tool-result', toolCallId: 'write', isError: failed, content: [{ type: 'text',
        text: `<path>/workspace/index.html</path>\n<type>file</type>\n<content>\n${outcome} file\n</content>` }] }],
    } } },
  ])
}

test('native write creation with empty diffs becomes one added file in history and live events', () => {
  for (const [content, diff] of [['<html>\n</html>\n', '+<html>\n+</html>'], ['one\r\ntwo\r\n', '+one\n+two'], ['', '']]) {
    const snapshot = writeLog(content!)
    const projection = createProjection('native', 'platform')
    for (const event of snapshot.events.slice(0, -1)) projection.apply(event)
    const pending = projection.drain().items.find(item => item.type === 'tool')!
    assert.equal(pending.status, 'running')
    projection.apply(snapshot.events.at(-1)!)
    const item = projection.drain().items.find(item => item.type === 'tool')!
    assert.equal(item.id, pending.id, 'Completion updates the original tool item')
    assert.equal(item.orderSeq, pending.orderSeq)
    assert.equal(item.status, 'done')
    assert.equal(item.content.kind, 'file_change')
    assert.deepEqual(item.content.changes, [{ path: '/workspace/index.html', kind: 'add', diff, contextual: false }])
    assert.equal(item.contentHash, contentHash(item))
    assert.deepEqual(projection.snapshot(), projectHistory(snapshot, 'platform'))
  }
})

test('write overwrite hunks remain modifications and do not invent a deleted empty line', () => {
  const snapshot = writeLog('before\ninserted\n', 'Updated', [{ path: '/workspace/index.html', oldText: null, newText: 'inserted' }])
  const item = projectHistory(snapshot, 'platform').find(item => item.type === 'tool')!
  assert.equal(item.content.kind, 'file_change')
  assert.deepEqual(item.content.changes, [{ path: '/workspace/index.html', kind: 'update', diff: '+inserted', contextual: true }])
})

test('unchanged overwrites, unknown acknowledgements and failed writes never become new files', () => {
  for (const snapshot of [writeLog('same', 'Updated'), writeLog('new', 'Possibly Created'), writeLog('new', 'Created', [], true),
    writeLog('new', 'Created', [{ path: '/workspace/index.html', oldText: null, newText: 'new' }], true)]) {
    const item = projectHistory(snapshot, 'platform').find(item => item.type === 'tool')!
    assert.equal(item.content.kind, 'tool_call')
    assert.equal(item.content.changes, undefined)
  }
})

test('cancelled streams drop undispatched tools and retain image references without fake attachment IDs', () => {
  const events = [...start,
    { type: 'assistant/chunk', data: { turn: 1, step: 1, chunk: { type: 'tool-call-delta', index: 0, id: 'dropped', name: 'bash', argumentsDelta: '{}' } } },
    assistant([], true),
    { type: 'user/message', data: { id: 'image', role: 'user', source: { kind: 'user' }, content: [{ type: 'image', attachment: { id: 'native-image' } }] } },
    { type: 'request/header', data: { header: { secret: 'private model config' } } },
  ]
  const items = projectHistory(log(events), 'platform')
  assert.ok(!items.some(item => item.content.callId === 'dropped'))
  assert.ok(items.some(item => item.content.text === '[图片暂不支持跨设备预览]'))
  assert.ok(!JSON.stringify(items).includes('private model config'))
})

test('DSH 0.2.3 action-card blocks never reach the timeline, while streaming or after the reply', () => {
  const card = '{"action":"enable_official_plugin","title":"思考翻译","brief":"把显示的思考过程翻译成中文。","details":{"name":"thinking-translation"}}'
  const intro = '思考翻译插件可以把显示的思考过程翻译成中文。\n\n点击下方「启用」即可。'
  const answer = `${intro}\n\n\`\`\`action-card\n${card}\n\`\`\``
  const events = log([...start, assistant([{ type: 'text', text: answer }])]).events
  const projection = createProjection('native', 'platform')
  projection.apply(events[0]!)
  projection.apply(events[1]!)
  const streamed: string[] = []
  // The deltas split the opening fence line and the JSON, as a streaming model does.
  const deltas = [`${intro}\n\n\`\``, `\`action-card\n${card.slice(0, 14)}`, `${card.slice(14)}\n\`\`\``]
  for (const [index, text] of deltas.entries()) {
    projection.stream(1, 1, { type: 'text-delta', index: 0, text }, 1002 + index, 1)
    const delta = projection.drain()
    assert.deepEqual(delta.removed, [], 'hiding a card block must not discard the streamed message')
    streamed.push(...delta.items.filter(item => item.type === 'message').map(item => String(item.content.text)))
  }
  assert.deepEqual(streamed, [`${intro}\n\n\`\``, intro, intro])
  projection.apply(events[2]!)
  const final = projection.drain()
  assert.deepEqual(final.removed, [])
  const message = final.items.find(item => item.type === 'message')!
  assert.equal(message.content.text, intro)
  assert.equal(message.status, 'done')
  const cold = projectHistory(log([...start, assistant([{ type: 'text', text: answer }])]), 'platform')
  assert.deepEqual(cold.filter(item => item.type === 'message').map(item => [item.id, item.content.text]), [[message.id, intro]])
})

test('a text block holding only an action-card block produces no message; user text is never filtered', () => {
  const onlyCard = '```action-card\n{"action":"enable_official_plugin","title":"t","brief":"b","details":{"name":"n"}}\n```'
  const items = projectHistory(log([...start,
    { type: 'user/message', data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: onlyCard }] }) },
    assistant([{ type: 'reasoning', text: '想一想' }, { type: 'text', text: onlyCard }]),
  ]), 'platform')
  assert.deepEqual(items.filter(item => item.type === 'message').map(item => [item.role, item.content.text]), [['user', onlyCard]])
  assert.equal(items.filter(item => item.content.kind === 'reasoning').length, 1)
})

test('compaction keeps original messages and ignores internal informational events', () => {
  const snapshot = log([...start, assistant([{ type: 'text', text: 'original' }]),
    { type: 'compaction/summary', data: { summary: 'compressed' } },
    { type: 'extension/notice', data: { note: 'future' } },
  ])
  const items = projectHistory(snapshot, 'platform')
  assert.ok(items.some(item => item.content.text === 'original'))
  assert.ok(items.some(item => item.type === 'marker' && item.content.kind === 'compact'))
  assert.ok(!items.some(item => item.content.eventType === 'extension/notice'))
})

test('canonical identities and hashes match the shared cross-language fixtures', async () => {
  const fixture = JSON.parse(await readFile(new URL('../../../contracts/dsh-bridge/1.0/fixtures/identity.json', import.meta.url), 'utf8'))
  for (const entry of fixture.sessionIds) assert.equal(sessionId(entry.connectorId, entry.externalSessionId), entry.sessionId)
  for (const entry of fixture.modelSelections) {
    const selection = { provider: entry.provider, model: entry.model, ...(entry.effort === null ? {} : { reasoningEffort: entry.effort }) }
    assert.equal(modelSelectionId(selection), entry.selectionId)
    assert.deepEqual(decodeModelSelection(entry.selectionId), selection)
  }
  for (const entry of fixture.permissionSelections) {
    assert.equal(permissionSelectionId(entry.preset), entry.selectionId)
    assert.equal(decodePermissionSelection(entry.selectionId), entry.preset)
  }
  for (const entry of fixture.timelineIds) assert.equal(itemId(entry.externalSessionId, entry.projectionKind, entry.businessId), entry.itemId)
  for (const entry of fixture.contentHashes) assert.equal(contentHash(entry), entry.contentHash)
  const rawItem = {
    type: 'tool' as const,
    status: 'done' as const,
    role: 'assistant',
    content: {
      kind: 'tool_call',
      title: 'bash',
      omitted: undefined,
      nested: { keep: 1, drop: undefined },
      items: ['a', undefined, 'b'],
    } as unknown as Record<string, null>,
  }
  const transportedItem = JSON.parse(JSON.stringify(rawItem))
  assert.equal(contentHash(rawItem), contentHash(transportedItem))
})

test('read cursors capture one complete inventory and truncated snapshots are never marked complete', async () => {
  const snapshot = log([...start, assistant([{ type: 'text', text: 'hello' }])])
  const records = [{ header: snapshot.session, live: true, persisted: true }]
  const router = new RuntimeRouter({ query: {
    listSessions: async () => records,
    readTitleSnapshots: async ids => ids.map(sessionId => ({ sessionId, status: 'fulfilled' as const, value: { session: snapshot.session } })),
    readSession: async () => snapshot,
  }, status: () => undefined }, 'instance')
  const params = { sessionId: sessionId('instance', 'native'), externalSessionId: 'native' }
  const limited = await router.request('getSessionSnapshot', { ...params, limit: 1 }, new AbortController().signal) as { complete: boolean, items: unknown[] }
  assert.equal(limited.complete, false)
  assert.equal(limited.items.length, 1)
  await assert.rejects(router.request('startTurn', params, new AbortController().signal), { code: 'UNSUPPORTED_OPERATION' })
  await assert.rejects(router.request('getSessionSnapshot', { ...params, sessionId: 'foreign' }, new AbortController().signal), /namespace/)
})


test('streamed tool JSON is parsed once per drain, not once per token', () => {
  const input = JSON.stringify({ command: 'x'.repeat(10_000) })
  const snapshot = log([...start, ...Array.from(input, argumentsDelta => ({ type: 'assistant/chunk',
    data: { turn: 1, step: 1, chunk: { type: 'tool-call-delta', index: 0, id: 'stream-call', name: 'bash', argumentsDelta } } }))])
  const parse = JSON.parse
  let parses = 0
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => { parses++; return parse(...args) }) as typeof JSON.parse
  try {
    const projection = createProjection('native', 'platform')
    for (const event of snapshot.events) projection.apply(event)
    assert.equal(parses, 0)
    assert.equal(projection.dirty, true)
    const delta = projection.drain()
    assert.equal(parses, 1)
    assert.equal(delta.items.find(item => item.type === 'tool')?.content.command, 'x'.repeat(10_000))
    projection.snapshot()
    assert.equal(parses, 1)
  } finally { JSON.parse = parse }
})


test('large replay yields to control work and observes cancellation before completing', async () => {
  const snapshot = log(Array.from({ length: 1000 }, () => ({ type: 'internal/test', data: {} })))
  const abort = new AbortController()
  const projection = createProjection('native', 'platform')
  let applied = 0
  const apply = projection.apply
  projection.apply = (...args) => {
    applied++
    const end = performance.now() + 0.05
    while (performance.now() < end) { /* deterministic CPU load crossing the replay slice */ }
    apply(...args)
  }
  const timer = setTimeout(() => abort.abort(), 0)
  try {
    await assert.rejects(replayHistory(projection, snapshot, abort.signal), { name: 'AbortError' })
    assert.ok(applied < snapshot.events.length)
  } finally { clearTimeout(timer) }
})

test('rc.1 transient frames do not advance the durable cursor or reopen a settled reply', () => {
  const projection = createProjection('native', 'platform')
  const events = log([...start, assistant([{ type: 'text', text: 'hello' }])]).events
  projection.apply(events[0]!)
  projection.apply(events[1]!)
  projection.stream(1, 1, { type: 'text-delta', index: 0, text: 'hel' }, 1002, 1)
  assert.equal(projection.throughSeq, 1)
  assert.ok(projection.drain().items.some(item => item.content.text === 'hel' && item.status === 'running'))
  projection.apply(events[2]!)
  projection.drain()
  projection.stream(1, 1, { type: 'text-delta', index: 0, text: 'stale' }, 1002, 1)
  assert.deepEqual(projection.drain(), { items: [], removed: [] })
  assert.ok(projection.snapshot().some(item => item.content.text === 'hello' && item.status === 'done'))
})

test('rc.1 failed attempts discard provisional blocks before the next attempt', () => {
  const projection = createProjection('native', 'platform')
  const events = log([...start, { type: 'assistant/attempt', data: { turn: 1, step: 1, stream: [] } }]).events
  projection.apply(events[0]!)
  projection.apply(events[1]!)
  projection.stream(1, 1, { type: 'text-delta', index: 0, text: 'failed prefix' }, 1002, 1)
  projection.drain()
  projection.apply(events[2]!)
  assert.equal(projection.drain().removed.length, 1)
  projection.stream(1, 1, { type: 'text-delta', index: 0, text: 'retry' }, 1003, 2)
  assert.ok(projection.drain().items.some(item => item.content.text === 'retry'))
})

test('multi-page list and snapshot captures release on final page or timer expiry without extra requests', async () => {
  const large = log([
    ...start,
    ...Array.from({ length: 1005 }, (_, i) => ({
      type: 'user/message',
      data: { id: `u-${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `msg-${i}` }] },
    })),
  ])
  const records = [
    { header: { ...large.session, id: 's-1' as never }, live: true, persisted: true },
    { header: { ...large.session, id: 's-2' as never }, live: true, persisted: true },
  ]
  const router = new RuntimeRouter({
    query: {
      listSessions: async () => records,
      readTitleSnapshots: async ids => ids.map(id => ({ sessionId: id, status: 'fulfilled' as const, value: { session: large.session } })),
      readSession: async () => large,
    },
    status: () => undefined,
  }, 'instance', 40)
  const signal = new AbortController().signal

  // 1. Multi-page listSessions releases inventory as soon as the final page is read.
  const firstList = await router.request('listSessions', { limit: 1 }, signal) as { nextCursor: string | null }
  assert.ok(firstList.nextCursor)
  assert.equal(router.hasInventoryPage, true)
  const secondList = await router.request('listSessions', { limit: 1, cursor: firstList.nextCursor }, signal) as { nextCursor: string | null }
  assert.equal(secondList.nextCursor, null)
  assert.equal(router.hasInventoryPage, false)

  // 2. Multi-page getSessionSnapshot releases history as soon as the final page is read.
  const params = { sessionId: sessionId('instance', 'native'), externalSessionId: 'native' }
  const firstSnap = await router.request('getSessionSnapshot', params, signal) as { nextCursor: string | null, items: unknown[] }
  assert.ok(firstSnap.nextCursor)
  assert.equal(firstSnap.items.length, 1000)
  assert.equal(router.hasHistoryPage, true)
  const secondSnap = await router.request('getSessionSnapshot', { ...params, cursor: firstSnap.nextCursor }, signal) as { nextCursor: string | null, items: unknown[] }
  assert.equal(secondSnap.nextCursor, null)
  assert.equal(router.hasHistoryPage, false)

  // 3. Abandoned multi-page captures expire and clear via timer without another request.
  await router.request('listSessions', { limit: 1 }, signal)
  await router.request('getSessionSnapshot', params, signal)
  assert.equal(router.hasInventoryPage, true)
  assert.equal(router.hasHistoryPage, true)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(router.hasInventoryPage, false)
  assert.equal(router.hasHistoryPage, false)
})

test('session visibility hides subagent and side conversations while keeping ordinary and rewind sessions', () => {
  const archived = new Set<string>()
  assert.equal(isHiddenOrigin(undefined), false)
  assert.equal(isHiddenOrigin('rewind'), false)
  assert.equal(isHiddenOrigin('subagent'), true)
  assert.equal(isHiddenOrigin('side'), true)
  assert.equal(sessionVisible({ id: 'main', hasUserMessage: true }, archived), true)
  assert.equal(sessionVisible({ id: 'rewound', origin: 'rewind', hasUserMessage: true }, archived), true)
  assert.equal(sessionVisible({ id: 'sub', origin: 'subagent', hasUserMessage: true }, archived), false)
  assert.equal(sessionVisible({ id: 'side', origin: 'side', hasUserMessage: true }, archived), false)
})

test('visibleReasoningEfforts hides non-default off on DeepSeek routes while keeping it elsewhere', () => {
  const efforts = [
    { id: 'off', name: 'Off' },
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
  ]
  for (const provider of ['deepseek-account', 'deepseek-official']) {
    assert.deepEqual(visibleReasoningEfforts(provider, { efforts, defaultEffort: 'high' }).map(e => e.id), ['low', 'high'])
    assert.deepEqual(visibleReasoningEfforts(provider, { efforts }).map(e => e.id), ['low', 'high'])
    assert.deepEqual(visibleReasoningEfforts(provider, { efforts, defaultEffort: 'off' }).map(e => e.id), ['off', 'low', 'high'])
  }
  for (const provider of ['openai', 'test']) {
    assert.deepEqual(visibleReasoningEfforts(provider, { efforts, defaultEffort: 'high' }).map(e => e.id), ['off', 'low', 'high'])
    assert.deepEqual(visibleReasoningEfforts(provider, { efforts }).map(e => e.id), ['off', 'low', 'high'])
  }
  assert.deepEqual(visibleReasoningEfforts('deepseek-official', undefined), [])
})

test('apply_patch enriches completed add, update, delete, and stopped partial commits into file_change diffs', () => {
  const patchText = [
    '*** Begin Patch',
    '*** Add File: ./new.ts',
    '+export const x = 1',
    '+export const y = 2',
    '*** Update File: mod.ts',
    '@@',
    ' keep',
    '+inserted',
    '*** Update File: mod2.ts',
    '@@',
    '-old',
    '+new',
    '*** Delete File: dead.ts',
    '*** End Patch',
  ].join('\n')
  const multiEvents = [
    ...start,
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'patch-1', name: 'apply_patch', arguments: JSON.stringify({ input: patchText }) } },
    { type: 'tool/result', data: {
      turn: 1, step: 1,
      meta: {
        diffs: [
          { path: 'mod.ts', oldText: null, newText: 'keep\ninserted' },
          { path: 'mod2.ts', oldText: 'old', newText: 'new' },
          { path: 'dead.ts', oldText: 'gone', newText: '' },
        ],
        stopped: false,
      },
      message: {
        content: [{
          type: 'tool-result', toolCallId: 'patch-1', isError: false,
          content: [{ type: 'text', text: 'Success. Updated the following files:\nA new.ts\nM mod.ts\nM mod2.ts\nD dead.ts' }],
        }],
      },
    } },
  ]
  const multiItem = projectHistory(log(multiEvents), 'platform').find(item => item.type === 'tool')!
  assert.equal(multiItem.content.kind, 'file_change')
  assert.deepEqual(multiItem.content.changes, [
    { path: 'new.ts', kind: 'add', diff: '+export const x = 1\n+export const y = 2', contextual: false },
    { path: 'mod.ts', kind: 'update', diff: '+keep\n+inserted', contextual: true },
    { path: 'mod2.ts', kind: 'update', diff: '-old\n+new', contextual: true },
    { path: 'dead.ts', kind: 'delete', diff: '-gone', contextual: false },
  ])

  const pureAddEvents = [
    ...start,
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'patch-add', name: 'apply_patch',
      arguments: JSON.stringify({ input: '*** Begin Patch\n*** Add File: solo.txt\n+hello\n*** End Patch' }) } },
    { type: 'tool/result', data: {
      turn: 1, step: 1, meta: { diffs: [], stopped: false },
      message: { content: [{ type: 'tool-result', toolCallId: 'patch-add', isError: false,
        content: [{ type: 'text', text: 'Success. Updated the following files:\nA solo.txt' }] }] },
    } },
  ]
  const addItem = projectHistory(log(pureAddEvents), 'platform').find(item => item.type === 'tool')!
  assert.equal(addItem.content.kind, 'file_change')
  assert.deepEqual(addItem.content.changes, [
    { path: 'solo.txt', kind: 'add', diff: '+hello', contextual: false },
  ])

  const stoppedPatch = [
    '*** Begin Patch',
    '*** Add File: created.ts',
    '+created',
    '*** Update File: skipped.ts',
    '@@',
    '-a',
    '+b',
    '*** Add File: unexecuted.ts',
    '+never',
    '*** End Patch',
  ].join('\n')
  const stoppedEvents = [
    ...start,
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'patch-stop', name: 'apply_patch', arguments: JSON.stringify({ input: stoppedPatch }) } },
    { type: 'tool/result', data: {
      turn: 1, step: 1,
      meta: { diffs: [{ path: 'done.ts', oldText: '1', newText: '2' }], stopped: true },
      message: {
        content: [{
          type: 'tool-result', toolCallId: 'patch-stop', isError: false,
          content: [{ type: 'text', text: [
            'Patch stopped after 2 of 4 operations.',
            'Completed:',
            'A created.ts',
            'M done.ts',
            'Failed:',
            '- operation 3 (update skipped.ts, patch line 4): mismatch',
            'Not executed:',
            '- operation 4 (add unexecuted.ts',
          ].join('\n') }],
        }],
      },
    } },
  ]
  const stoppedItem = projectHistory(log(stoppedEvents), 'platform').find(item => item.type === 'tool')!
  assert.equal(stoppedItem.content.kind, 'file_change')
  assert.deepEqual(stoppedItem.content.changes, [
    { path: 'created.ts', kind: 'add', diff: '+created', contextual: false },
    { path: 'done.ts', kind: 'update', diff: '-1\n+2', contextual: true },
  ])

  const failedEvents = [
    ...start,
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'patch-fail', name: 'apply_patch',
      arguments: JSON.stringify({ input: '*** Begin Patch\n*** Add File: fail.ts\n+no\n*** End Patch' }) } },
    { type: 'tool/result', data: {
      turn: 1, step: 1, meta: { diffs: [{ path: 'fail.ts', oldText: 'a', newText: 'b' }] },
      message: { content: [{ type: 'tool-result', toolCallId: 'patch-fail', isError: true,
        content: [{ type: 'text', text: 'Failed' }] }] },
    } },
  ]
  const failedItem = projectHistory(log(failedEvents), 'platform').find(item => item.type === 'tool')!
  assert.equal(failedItem.content.kind, 'tool_call')
  assert.equal(failedItem.content.changes, undefined)
})

test('RuntimeConfiguration.state reads cold 0.3.x projections via getProjections without projections.restore', async () => {
  const snapshot = log([...start])
  const openedData = { readonlyMarker: true }
  const openedCalls: unknown[][] = []
  const getProjectionsCalls: unknown[][] = []
  const projections = {
    getProjections: (subject: unknown, keys: readonly string[]) => {
      getProjectionsCalls.push([subject, keys])
      return {
        asOfSeq: 1,
        values: {
          modelSelection: { next: { provider: 'deepseek-official', model: 'deepseek-reasoner', reasoningEffort: 'high' } },
          permissions: { currentValue: 'workspace-write' },
          agentPreset: 'standard',
        },
        meta: { modelSelection: {}, permissions: {}, agentPreset: {} },
      }
    },
    getProjectionsFromCache: () => undefined,
  }
  const sessionData = {
    open: async (id: unknown, options: unknown) => {
      openedCalls.push([id, options])
      return openedData
    },
  }
  const ctx = {
    sessions: { get: () => undefined },
    sessionQuery: { readSession: async () => snapshot },
    get: (key: string) => (key === 'sessionProjections' ? projections : key === 'sessionData' ? sessionData : undefined),
  }
  const config = new RuntimeConfiguration(ctx as never)
  const state = await config.state('native' as never, snapshot)
  assert.deepEqual(openedCalls, [['native', { mode: 'read' }]])
  assert.equal(getProjectionsCalls.length, 1)
  assert.equal(getProjectionsCalls[0]![0], openedData)
  assert.equal(state.metadata.agentPreset, 'standard')
  assert.equal(state.metadata.modelSelection?.model, 'deepseek-reasoner')
  assert.equal(state.metadata.permissionPreset?.id, 'workspace-write')
  assert.equal(state.metadata.configurationSeq, 1)
})
