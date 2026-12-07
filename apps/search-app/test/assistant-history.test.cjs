const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const compile = name => ts.transpileModule(fs.readFileSync(`apps/search-app/miniprogram/utils/${name}.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
const jyutping = {}
vm.runInNewContext(compile('entry-jyutping'), { exports: jyutping })
const stream = {}
vm.runInNewContext(compile('assistant-stream'), { exports: stream, require: () => jyutping })
const progress = {}
vm.runInNewContext(compile('assistant-progress'), { exports: progress })
const api = {}, calls = []
vm.runInNewContext(compile('assistant-history'), { exports: api, require: name => name === './assistant-stream' ? stream : name === './assistant-progress' ? progress : name === './auth' ? { auth: { getSessionVersion: () => 1 } } : { default: async (path, options) => { calls.push({ path, options }); return { conversations: [] } } } })
test('history requests use authenticated shared client and encode conversation id', async () => {
  await api.listConversations(); await api.loadConversation('id/one')
  assert.equal(calls[0].path, '/assistant/conversations')
  assert.equal(calls[1].path, '/assistant/conversations/id%2Fone')
  assert.equal(calls[0].options.promptLogin, false)
  assert.equal(calls[0].options.auth, undefined)
})
test('groups use local calendar boundaries including the previous six days', () => {
  const now = new Date(2026, 11, 4, 12)
  const rows = [0, 1, 6, 7].map(days => ({ id: String(days), updatedAt: new Date(2026, 11, 4 - days, 10).toISOString() }))
  const groups = api.conversationGroups(rows, now)
  assert.equal(JSON.stringify(groups.map(group => [group.label, group.items.map(item => item.id)])), JSON.stringify([['今天', ['0']], ['最近 7 天', ['1', '6']], ['更早', ['7']]]))
  assert.equal(api.conversationGroups([], now).length, 0)
})
test('history restores text, safe markdown, current tool blocks and timing', () => {
  const rows = api.historyRows([
    { id: 'u', role: 'user', parts: [{ type: 'text', text: '饮茶' }] },
    { id: 'a', role: 'assistant', metadata: { timing: { elapsedMs: 1300 } }, parts: [{ type: 'text', text: '**回答** <script>' }, { type: 'tool-show_blocks', output: { blocks: [{ type: 'word_card', entry: { entryId: 'entry', entryName: '饮茶' } }, { type: 'text', markdown: '**说明**' }] } }] },
    { id: 'action', role: 'user', metadata: { kind: 'action' }, parts: [{ type: 'text', text: '再来一组同类练习' }] },
  ])
  assert.equal(rows.length, 3)
  assert.equal(rows[2].action, true)
  assert.equal(rows[2].text, '再来一组同类练习')
  assert.equal(rows[1].elapsed, '1.3')
  assert.equal(rows[1].status, '')
  assert.equal(rows[1].fromHistory, true)
  assert.equal(rows[1].blocks[0].entry.entryId, 'entry')
  assert.equal(rows[1].blocks[1].nodes[0].children[0].name, 'strong')
  assert.equal(rows[1].nodes[0].children[1].text, ' <script>')
})

function cacheFixture() {
  let version = 1, time = 100000
  const pending = [], exports = {}
  vm.runInNewContext(compile('assistant-history'), { exports, Date: class extends Date { static now() { return time } }, require: name => name === './assistant-stream' ? stream : name === './assistant-progress' ? progress : name === './auth' ? { auth: { getSessionVersion: () => version } } : { default: () => new Promise((resolve, reject) => pending.push({ resolve, reject })) } })
  return { api: exports, pending, advance(ms) { time += ms }, changeAccount() { version++ } }
}
const conversation = id => ({ id, title: '饮茶', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z' })
test('loaded history reopens from cache and simultaneous opens share a request', async () => {
  const f = cacheFixture()
  assert.equal(f.api.cachedConversations(), null)
  const first = f.api.listConversations(), second = f.api.listConversations()
  assert.equal(first, second); assert.equal(f.pending.length, 1)
  f.pending[0].resolve({ conversations: [conversation('one')] }); await first
  assert.equal(f.api.cachedConversations()[0].id, 'one')
  await f.api.listConversations(); assert.equal(f.pending.length, 1)
})
test('stale history remains visible through failed refresh; retry fetches again', async () => {
  const f = cacheFixture(), first = f.api.listConversations()
  f.pending[0].resolve({ conversations: [conversation('one')] }); await first
  f.advance(31000)
  const refresh = f.api.listConversations()
  assert.equal(f.api.cachedConversations()[0].id, 'one')
  f.pending[1].reject(new Error('offline')); await assert.rejects(refresh)
  assert.equal(f.api.cachedConversations()[0].id, 'one')
  const retry = f.api.listConversations(); assert.equal(f.pending.length, 3)
  f.pending[2].resolve({ conversations: [] }); await retry
  assert.equal(f.api.cachedConversations().length, 0)
  await f.api.listConversations(); assert.equal(f.pending.length, 3)
})
test('account changes discard cached history and late responses cannot restore it', async () => {
  const f = cacheFixture(), old = f.api.listConversations()
  f.changeAccount(); assert.equal(f.api.cachedConversations(), null)
  const fresh = f.api.listConversations()
  f.pending[1].resolve({ conversations: [conversation('new-account')] }); await fresh
  f.pending[0].resolve({ conversations: [conversation('old-account')] }); await old
  assert.equal(f.api.cachedConversations()[0].id, 'new-account')
})
test('completed conversations update cached list and cannot be overwritten by an older refresh', async () => {
  const f = cacheFixture(), first = f.api.listConversations()
  f.pending[0].resolve({ conversations: [conversation('old')] }); await first
  f.advance(31000); const stale = f.api.listConversations()
  f.api.rememberConversation('new', '新问题')
  assert.equal(f.api.cachedConversations()[0].id, 'new')
  f.pending[1].resolve({ conversations: [conversation('old')] }); await stale
  assert.equal(f.api.cachedConversations()[0].id, 'new')
})

test('delete uses DELETE and encoded ID, removes cache entry, and ignores late stale lists', async () => {
  const f = cacheFixture(), initial = f.api.listConversations()
  f.pending[0].resolve({ conversations: [conversation('old'), conversation('keep')] }); await initial
  f.advance(31000); const stale = f.api.listConversations()
  const deletion = f.api.deleteConversation('old')
  f.pending[2].resolve({ ok: true }); await deletion
  assert.equal(JSON.stringify(f.api.cachedConversations().map(item => item.id)), '["keep"]')
  f.pending[1].resolve({ conversations: [conversation('old')] }); await stale
  assert.equal(f.api.cachedConversations()[0].id, 'keep')
  await api.deleteConversation('id/one')
  assert.equal(calls.at(-1).path, '/assistant/conversations/id%2Fone')
  assert.equal(calls.at(-1).options.method, 'DELETE')
})
test('delete failure keeps cache; an already deleted record is safely removed', async () => {
  const f = cacheFixture(), initial = f.api.listConversations()
  f.pending[0].resolve({ conversations: [conversation('old')] }); await initial
  const failed = f.api.deleteConversation('old'); f.pending[1].reject({ statusCode: 503 }); await assert.rejects(failed)
  assert.equal(f.api.cachedConversations().length, 1)
  const absent = f.api.deleteConversation('old'); f.pending[2].reject({ statusCode: 404 }); await absent
  assert.equal(f.api.cachedConversations().length, 0)
})

test('history keeps the full quiz action report instead of replacing it with a short label', () => {
  const text = '我完成了练习，答对 0/3 题：第 1 题「睇楼要问周边有冇____出口。」选了「巴士站」答错，答案「地铁站」。请讲解我答错的题。'
  const rows = api.historyRows([{ id: 'report', role: 'user', metadata: { kind: 'action' }, parts: [{ type: 'text', text }] }])
  assert.equal(rows[0].action, true)
  assert.equal(rows[0].text, text)
})
