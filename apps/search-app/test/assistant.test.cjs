const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
function moduleAt(name, require = () => ({}), globals = {}) {
  const exports = {}
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(`apps/search-app/miniprogram/utils/${name}.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, { exports, require, ...globals })
  return exports
}
const jyutping = moduleAt('entry-jyutping')
const stream = moduleAt('assistant-stream', name => name === './entry-jyutping' ? jyutping : {})
const progress = moduleAt('assistant-progress')
const event = value => `data: ${JSON.stringify(value)}\n\n`
const arrayBuffer = bytes => Uint8Array.from(bytes).buffer

test('UTF-8 and SSE preserve Chinese and emoji at every possible byte split', () => {
  const value = { type: 'text-delta', delta: '粤语「饮茶」😀\n下一行' }
  const bytes = Buffer.from(event(value) + 'data: [DONE]\n\n')
  for (let split = 0; split <= bytes.length; split++) {
    const received = [], parser = stream.createAssistantStream(item => received.push(item))
    parser.feed(arrayBuffer(bytes.subarray(0, split))); parser.feed(arrayBuffer(bytes.subarray(split))); parser.end()
    assert.deepEqual(JSON.parse(JSON.stringify(received)), [value])
  }
})
test('one-byte chunks and CRLF keep all event lines and flush the final line', () => {
  const received = [], parser = stream.createAssistantStream(item => received.push(item))
  const bytes = Buffer.from(': comment\r\n' + event({ type: 'start' }).replaceAll('\n', '\r\n') + 'data: {"type":"finish"}')
  for (const byte of bytes) parser.feed(arrayBuffer([byte]))
  parser.end()
  assert.deepEqual(received.map(item => item.type), ['start', 'finish'])
})
test('comparison preserves labeled text and entries while corpus reuses example lists', () => {
  const entry = { entryId: 'uuid', entryName: '饮茶' }
  const blocks = stream.displayBlocks([{ type: 'quiz' }, { type: 'unknown' }, { type: 'compare_table', columns: ['语料', '用法说明'], rows: [{ label: '饮茶', cells: [{ kind: 'entry', entry }, { kind: 'text', text: '说明' }] }] }, { type: 'corpus_results', entries: [entry] }])
  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].type, 'compare_table')
  assert.equal(blocks[0].rows[0].label, '饮茶')
  assert.equal(blocks[0].rows[0].cells[0].entry.entryId, 'uuid')
  assert.equal(blocks[0].rows[0].cells[1].columnLabel, '用法说明')
  assert.equal(blocks[0].rows[0].cells[1].nodes[0].children[0].text, '说明')
  assert.equal(blocks[1].type, 'example_list')
  assert.equal(blocks[1].entries[0].entryId, 'uuid')
})
function fixture(responses, platform = 'ios', supportsChunks = true, sdk = '3.0.0') {
  let requests = [], refreshes = 0, version = 0, token = 'old', onChunk
  const auth = { ensureLogin: async () => token, getSessionVersion: () => version, getAccessToken: () => token, refreshAccessToken: async () => { refreshes++; token = 'new'; return token }, clearSession() { version++; token = '' } }
  const wx = { getSystemInfoSync: () => ({ platform, SDKVersion: sdk }), canIUse: () => supportsChunks, request(options) {
    requests.push(options)
    const response = responses.shift()
    queueMicrotask(() => {
      if (response.fail) return options.fail()
      if (response.chunks) for (const byte of Buffer.from(response.chunks)) onChunk({ data: arrayBuffer([byte]) })
      options.success({ statusCode: response.status || 200, data: response.data || '' })
    })
    return { onChunkReceived(callback) { onChunk = callback }, abort() {} }
  } }
  const api = moduleAt('assistant', name => name === './assistant-stream' ? stream : name === './assistant-progress' ? progress : name === './auth' ? { auth } : name === '../config/api' ? { API: { baseUrl: 'https://example.test' } } : {}, { wx })
  return { api, requests, refreshes: () => refreshes }
}
test('stream renders only show_blocks output, concatenates text, and retains partial results on stream error', async () => {
  const f = fixture([{ chunks: event({ type: 'tool-input-start', toolCallId: 'search', toolName: 'search_corpus' }) + event({ type: 'tool-output-available', toolCallId: 'search', output: { blocks: [{ type: 'text', markdown: '内部检索' }] } }) + event({ type: 'tool-input-start', toolCallId: 'show', toolName: 'show_blocks' }) + event({ type: 'tool-output-available', toolCallId: 'show', output: { blocks: [{ type: 'text', markdown: '公开组件' }] } }) + event({ type: 'text-delta', delta: '饮茶😀' }) + event({ type: 'error', errorText: '稍后再试' }) }])
  let result
  await f.api.sendAssistant('id', { kind: 'text', text: 'test' }, { source: 'tab' }, value => { result = value }).promise
  assert.equal(result.text, '饮茶😀'); assert.equal(result.blocks.length, 1); assert.equal(result.blocks[0].markdown, '公开组件'); assert.equal(result.error, '稍后再试')
  assert.equal(f.requests[0].timeout, 60000)
})
test('401 refreshes once and retries with the same conversation and new token', async () => {
  const f = fixture([{ status: 401, chunks: JSON.stringify({ error: 'Invalid or expired token' }) }, { chunks: event({ type: 'finish' }) }])
  await f.api.sendAssistant('same-id', { kind: 'text', text: 'test' }, { source: 'tab' }, () => {}).promise
  assert.equal(f.refreshes(), 1); assert.equal(f.requests[1].header.Authorization, 'Bearer new'); assert.equal(f.requests[1].data.id, 'same-id')
})
test('chunked HTTP quota errors preserve top-level code; do not retry 429', async () => {
  const f = fixture([{ status: 429, chunks: JSON.stringify({ error: 'Daily limit reached', code: 'QUOTA_EXCEEDED', quota: { remaining: 0 } }) }])
  await assert.rejects(f.api.sendAssistant('id', { kind: 'text', text: 'test' }, { source: 'tab' }, () => {}).promise, error => error.data.code === 'QUOTA_EXCEEDED' && f.api.assistantErrorMessage(error).includes('次数已用完'))
  assert.equal(f.requests.length, 1)
})
test('DevTools streams chunks and emits intermediate updates', async () => {
  const f = fixture([{ chunks: event({ type: 'text-delta', delta: '回' }) + event({ type: 'text-delta', delta: '答' }) + event({ type: 'finish', messageMetadata: { timing: { elapsedMs: 1200 } } }) }], 'devtools')
  const updates = []
  await f.api.sendAssistant('id', { kind: 'text', text: 'test' }, { source: 'tab' }, value => updates.push(value)).promise
  assert.equal(f.requests[0].enableChunked, true)
  assert.equal(f.requests[0].url.endsWith('?stream=0'), false)
  assert.equal(updates[0].text, '回'); assert.equal(updates.at(-1).text, '回答')
})
test('unsupported chunk reception or old SDK uses nonstream fallback', async () => {
  for (const [supports, sdk] of [[false, '3.0.0'], [true, '2.19.0']]) {
    const f = fixture([{ data: { message: { text: '回答', blocks: [], timing: { elapsedMs: 1200 } } } }], 'devtools', supports, sdk)
    await f.api.sendAssistant('id', { kind: 'text', text: 'test' }, { source: 'tab' }, () => {}).promise
    assert.equal(f.requests[0].enableChunked, false); assert(f.requests[0].url.endsWith('?stream=0'))
  }
})
test('an interrupted stream is not automatically replayed and network failures have a separate message', async () => {
  const f = fixture([{ chunks: event({ type: 'text-delta', delta: '部分回答' }) }])
  await assert.rejects(f.api.sendAssistant('id', { kind: 'text', text: 'test' }, { source: 'tab' }, () => {}).promise)
  assert.equal(f.requests.length, 1); assert.match(f.api.assistantErrorMessage({ code: 'NETWORK_ERROR' }), /网络/)
})
test('markdown uses text nodes for model content while supporting bold and list markers', () => {
  const nodes = stream.assistantMarkdown('- **饮茶** <script>')
  assert.equal(nodes[0].children[1].name, 'strong'); assert.equal(nodes[0].children[2].type, 'text'); assert.equal(nodes[0].children[2].text, ' <script>')
})

test('progress shows real tool queries and completion without exposing tool output', async () => {
  const f = fixture([{ chunks: event({ type: 'tool-input-start', toolCallId: 's', toolName: 'search_corpus' }) + event({ type: 'tool-input-available', toolCallId: 's', toolName: 'search_corpus', input: { query: '行 vs 走' } }) + event({ type: 'tool-output-available', toolCallId: 's', output: { results: ['internal-only'] } }) + event({ type: 'finish', messageMetadata: { timing: { elapsedMs: 2300 } } }) }])
  const updates = []
  await f.api.sendAssistant('id', { kind: 'text', text: 'test' }, { source: 'tab' }, value => updates.push(value)).promise
  assert.equal(updates[0].activities[0].state, 'running')
  const last = updates.at(-1)
  assert.equal(last.activities[0].query, '行 vs 走')
  assert.equal(last.activities[0].state, 'done')
  assert.equal(last.blocks.length, 0)
  assert.equal(JSON.stringify(last).includes('internal-only'), false)
})
test('nonstream progress uses only server-reported tool timings', async () => {
  const f = fixture([{ data: { message: { text: '回答', blocks: [], timing: { elapsedMs: 1200, tools: [{ tool: 'search_corpus', ms: 800 }, { tool: 'show_blocks', ms: 10 }] } } } }], 'devtools', false)
  let result
  await f.api.sendAssistant('id', { kind: 'text', text: 'test' }, { source: 'tab' }, value => { result = value }).promise
  assert.equal(result.activities.length, 1)
  assert.equal(result.activities[0].elapsed, '0.8')
  assert.equal(result.activities[0].query, '')
  assert.equal(result.activities[0].state, 'done')
})

test('AI cards and example rows show all section readings in source order without duplicates', () => {
  const entry = { entryId: 'entry', entryName: '行', jyutping: 'hang4', content: { sections: [{ jyutping: 'hang4' }, { jyutping: 'haang4' }, { jyutping: 'hong4 / hang6' }] } }
  const blocks = stream.displayBlocks([{ type: 'word_card', entry }, { type: 'example_list', entries: [entry] }])
  assert.equal(blocks[0].entry.allJyutping, 'hang4 / haang4 / hong4 / hang6')
  assert.equal(blocks[1].entries[0].allJyutping, 'hang4 / haang4 / hong4 / hang6')
  assert.equal(entry.jyutping, 'hang4')
  assert.equal(stream.displayBlocks([{ type: 'word_card', entry: { entryId: 'x', entryName: '唔该', jyutping: 'm4 goi1' } }])[0].entry.allJyutping, 'm4 goi1')
})

test('AI primary-only cards hydrate canonical readings and deduplicate streaming requests', async () => {
  const { createReadingCache } = moduleAt('assistant-readings')
  let calls = 0, finish
  const cache = createReadingCache(() => { calls++; return new Promise(resolve => { finish = resolve }) })
  const blocks = [{ type: 'word_card', entry: { entryId: 'xing', entryName: '行', jyutping: 'hang4' } }]
  const first = cache.load(blocks), second = cache.load(blocks)
  assert.equal(calls, 1)
  finish({ allJyutping: 'hang4 / haang4 / hong4 / hang6' })
  await Promise.all([first, second])
  assert.equal(cache.apply(stream.displayBlocks(blocks))[0].entry.allJyutping, 'hang4 / haang4 / hong4 / hang6')
  await cache.load(blocks)
  assert.equal(calls, 1)
  assert.equal(blocks[0].entry.allJyutping, undefined)
})
test('reading enrichment failures retain cards and allow retry', async () => {
  const { createReadingCache } = moduleAt('assistant-readings')
  let calls = 0
  const cache = createReadingCache(async () => { if (++calls === 1) throw Error('offline'); return { allJyutping: 'hang4 / haang4' } })
  const blocks = [{ type: 'example_list', entries: [{ entryId: 'xing', jyutping: 'hang4' }] }]
  await cache.load(blocks)
  assert.equal(cache.apply(blocks)[0].entries[0].jyutping, 'hang4')
  await cache.load(blocks)
  assert.equal(cache.apply(blocks)[0].entries[0].allJyutping, 'hang4 / haang4')
})

test('stop answer aborts the request, preserves partial output, and invalidates late updates', () => {
  let page, aborted = 0, invalidated = 0, quota = 0
  const source = fs.readFileSync('apps/search-app/miniprogram/pages/assistant/assistant-page.ts', 'utf8')
  const pageModule = {}
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, {
    exports: pageModule, Page: value => { page = value }, clearInterval() {},
    require: name => name.endsWith('/config/api') ? { API: { examples_pool: ['a', 'b', 'c'] } } : name.endsWith('/assistant-quiz') ? { createQuizState: () => ({}) } : name.endsWith('/assistant-readings') ? { createReadingCache: () => ({}) } : name.endsWith('/assistant-history') ? { invalidateConversations: () => { invalidated++ } } : {},
  })
  pageModule.registerAssistantPage()
  const host = { _run: 7, _request: { cancel() { aborted++ } }, data: { busy: true, messages: [{ id: 'user', role: 'user', text: '行' }, { id: 'answer', role: 'assistant', text: '已收到的回答', blocks: [{ type: 'text' }], status: '正在查资料…', activities: [{ state: 'running' }, { state: 'done' }] }] }, setData(value) { Object.assign(this.data, value) }, loadQuota() { quota++ } }
  page.onStop.call(host)
  assert.equal(aborted, 1)
  assert.equal(host._run, 8)
  assert.equal(host.data.busy, false)
  assert.equal(host.data.messages[1].text, '已收到的回答')
  assert.equal(host.data.messages[1].blocks.length, 1)
  assert.equal(host.data.messages[1].status, '')
  assert.equal(host.data.messages[1].stopped, true)
  assert.equal(host.data.messages[1].activities[0].state, 'interrupted')
  assert.equal(host.data.messages[1].activities[1].state, 'done')
  assert.equal(invalidated, 1)
  assert.equal(quota, 1)
  page.onStop.call(host)
  assert.equal(aborted, 1)
})

test('quiz grades once, preserves answers across streamed updates, and builds action details', () => {
  const { createQuizState, quizResultLabel } = moduleAt('assistant-quiz')
  const state = createQuizState()
  const blocks = [{ type: 'quiz', questions: [
    { questionId: 1, stemPre: '呢度', stemPost: '方唔方便？', options: [{ text: '治安' }, { text: '交通' }], answerIndex: 1, explanation: '问交通方便' },
    { questionId: 2, stemPre: '搭', stemPost: '去', options: [{ text: '地铁' }, { text: '巴士' }], answerIndex: 0 },
  ] }]
  assert.equal(stream.displayBlocks(blocks)[0].type, 'quiz')
  assert.equal(state.apply('a', blocks)[0].questions[0].selectedIndex, -1)
  state.answer('a', 0, 0, 0)
  state.answer('a', 0, 0, 1)
  let quiz = state.apply('a', stream.displayBlocks(blocks))[0]
  assert.equal(quiz.questions[0].selectedIndex, 0)
  assert.equal(quiz.answered, 1)
  assert.equal(quiz.complete, false)
  state.answer('a', 0, 1, 0)
  quiz = state.apply('a', blocks)[0]
  assert.equal(quiz.correct, 1)
  assert.equal(quiz.complete, true)
  assert.match(quizResultLabel(quiz), /答对 1\/2 题/)
  assert.match(quizResultLabel(quiz), /选了「治安」答错，答案「交通」/)
  assert.equal(state.apply('other', blocks)[0].answered, 0)
  state.clear()
  assert.equal(state.apply('a', blocks)[0].answered, 0)
})

test('stacked pages open the chat page; tab pages switch tabs without relaunch', async () => {
  const calls = []
  const api = moduleAt('assistant', name => name === './auth' ? { requireLogin: async () => true } : name === './analytics' ? { track() {} } : {}, { wx: { reLaunch: options => calls.push(['reLaunch', options.url]), switchTab: options => calls.push(['switchTab', options.url]), navigateTo: options => calls.push(['navigateTo', options.url]) } })
  await api.openAssistant({ route: 'pages/entry-detail/entry-detail' }, { source: 'search_result', query: '行' }, '「行」是什么意思，怎么用？')
  assert.deepEqual(calls[0], ['navigateTo', '/pages/assistant-chat/assistant-chat'])
  const entry = api.takeAssistantEntry()
  assert.equal(entry.context.query, '行')
  assert.equal(entry.text, '「行」是什么意思，怎么用？')
  await api.openAssistant({ route: 'pages/search-result/search-result' }, { source: 'tab' })
  assert.equal(calls[1][0], 'navigateTo')
  await api.openAssistant({ route: 'pages/index/index' }, { source: 'tab' })
  assert.deepEqual(calls[2], ['switchTab', '/pages/assistant/assistant'])
})

test('entry click tracking caps query at 100 characters without trimming the chat context', async () => {
  const tracked = []
  const api = moduleAt('assistant', name => name === './auth' ? { requireLogin: async () => true } : name === './analytics' ? { track: (name, props) => tracked.push([name, props]) } : {}, { wx: { navigateTo() {}, switchTab() {} } })
  const query = '行'.repeat(150)
  await api.openAssistant({ route: 'pages/search-result/search-result' }, { source: 'search_result', query })
  assert.equal(JSON.stringify(tracked), JSON.stringify([['assistant_entry_click', { source: 'search_result', query: '行'.repeat(100) }]]))
  assert.equal(api.takeAssistantEntry().context.query, query)
  await api.openAssistant({ route: 'pages/index/index' }, { source: 'daily_entry', entryId: 'e1' })
  assert.equal(JSON.stringify(tracked[1]), JSON.stringify(['assistant_entry_click', { source: 'daily_entry', entryId: 'e1' }]))
})

test('assistant interactions keep source locations, ignore disabled suggestions and deduplicate quiz answers', () => {
  let page
  const tracked = [], sent = [], navigated = []
  const exports = {}
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/search-app/miniprogram/pages/assistant/assistant-page.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText, {
    exports, Page: value => { page = value }, wx: { navigateTo: value => navigated.push(value) },
    require: name => name.endsWith('/config/api') ? { API: { examples_pool: ['欢迎'] } }
      : name.endsWith('/analytics') ? { track: (name, props) => tracked.push({ name, props }) }
      : name.endsWith('/assistant-quiz') ? moduleAt('assistant-quiz')
      : name.endsWith('/assistant-readings') ? { createReadingCache: () => ({}) } : {},
  })
  exports.registerAssistantPage()
  const blocks = stream.displayBlocks([{ type: 'unknown' }, { type: 'corpus_results', entries: [{ entryId: 'entry' }] }, { type: 'suggestions', items: ['再举例'] }, { type: 'quiz', questions: [{ questionId: 1752, options: [{ text: '敏感选项' }, { text: '答案' }], answerIndex: 1 }] }])
  const host = { ...page, _id: 'conversation', data: { ...page.data, examples: ['欢迎'], messages: [{ id: 'row', fromHistory: false, blocks: page._quiz.apply('row', blocks) }] }, setData(value) { Object.assign(this.data, value) }, send(text) { sent.push(text) } }
  const event = data => ({ currentTarget: { dataset: data } })
  host.onSuggestion(event({ index: 0 }))
  assert.deepEqual(JSON.parse(JSON.stringify(tracked.pop())), { name: 'assistant_suggestion_click', props: { conversationId: 'conversation', origin: 'welcome', action: 'send', text: '欢迎', position: 0 } })
  host.data.busy = true
  host.onSuggestion(event({ row: 'row', block: 1, index: 0 }))
  host.data.busy = false; host.data.remaining = 0
  host.onSuggestion(event({ row: 'row', block: 1, index: 0 }))
  assert.equal(tracked.length, 0)
  host.data.remaining = 10
  host.onSuggestion(event({ row: 'row', block: 1, index: 0 }))
  assert.equal(tracked[0].props.answerBlockIndex, 2)
  host.onEntry(event({ row: 'row', block: 0, index: 0, id: 'entry' }))
  assert.equal(tracked[1].props.answerBlockType, 'corpus_results')
  assert.equal(tracked[1].props.answerBlockIndex, 1)
  assert.equal(navigated.length, 1)
  const answer = event({ row: 'row', block: 2, question: 0, option: 1 })
  host.onQuizAnswer(answer); host.onQuizAnswer(answer)
  assert.equal(tracked.filter(e => e.name === 'assistant_quiz_answer').length, 1)
  assert.equal(tracked.at(-1).props.correct, true)
  assert.equal(tracked.at(-1).props.fromHistory, false)
  assert.equal(tracked.at(-1).props.answerBlockIndex, 3)
  host._quiz.clear()
  host.data.messages = [{ id: 'row', fromHistory: true, blocks: host._quiz.apply('row', blocks) }]
  host.onQuizAnswer(answer)
  assert.equal(tracked.at(-1).props.fromHistory, true)
  assert.equal(tracked.at(-1).props.questionId, 1752)
  assert.equal(JSON.stringify(tracked).includes('敏感选项'), false)
  assert.deepEqual(sent, ['欢迎', '再举例'])
})

test('display locations survive repeated transforms and comparison positions count entry cells only', () => {
  const blocks = stream.displayBlocks([{ type: 'unknown' }, { type: 'compare_table', rows: [
    { cells: [{ kind: 'text', text: '说明' }, { kind: 'entry', entry: { entryId: 'a' } }] },
    { cells: [{ kind: 'entry', entry: { entryId: 'b' } }] },
  ] }, { type: 'corpus_results', entries: [] }])
  const again = stream.displayBlocks(blocks)
  assert.equal(again[0].answerBlockIndex, 1)
  assert.equal(again[0].rows[0].cells[1].position, 0)
  assert.equal(again[0].rows[1].cells[0].position, 1)
  assert.equal(again[1].answerBlockType, 'corpus_results')
  assert.equal(again[1].answerBlockIndex, 2)
})
