const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
function evaluate(file, dependencies, globals = {}) {
  const exports = {}
  const code = ts.transpileModule(fs.readFileSync(`apps/search-app/miniprogram/${file}`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  vm.runInNewContext(code, { exports, require: name => dependencies[name] || (name === './entry-jyutping' ? evaluate('utils/entry-jyutping.ts', {}) : name.endsWith('/api-error') ? evaluate('utils/api-error.ts', {}) : {}), console, ...globals })
  return exports
}
function entry(id, name = id) {
  return { entryId: id, corpusId: Number(id), entryName: name, meaning: null, jyutping: null, contentAttribute: 'oral', mediaTypes: [], available: true,
    source: { categoryName: 'test', categoryDisplayName: null }, category: { primary: null, secondary: null }, tags: { precise: [], related: [], recommended: [] },
    assets: { audioUrl: null }, content: { sections: [] } }
}
function response(primary, similar = [], recommended = []) {
  return { schemaVersion: 2, primary, similar, recommended, cursors: { similarNext: 'opaque-next', recommendedNext: 'rec-next' }, sectionStatus: { primary: 'success', semantic: 'success' } }
}
function deferred() { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
function api(request = async () => response(null)) { return evaluate('utils/search-v2.ts', { './http': { default: request } }) }
test('recommendation requests retain opaque current-page cursor, media and original primary; tags use primary-only', async () => {
  const calls = [], service = api(async url => { calls.push(url); return response(null) })
  await service.fetchSearch('船', 'r', { part: 'recommended', cursor: 'rec+1', similarPageCursor: 'page+2', mediaType: 'audio', primaryCorpusId: 42 })
  const params = new URL(calls[0], 'https://test').searchParams
  assert.equal(params.get('similarCursor'), 'page+2'); assert.equal(params.get('recommendedCursor'), 'rec+1')
  assert.equal(params.get('mediaType'), 'audio'); assert.equal(params.get('primaryCorpusId'), '42')
  assert.equal(params.has('mixSuggestions'), false)
  await service.fetchSearch('船尾', 'r', { primaryOnly: true })
  assert.equal(new URL(calls[1], 'https://test').searchParams.get('section'), 'primary')
})
test('suggestion labels select corpus ID, preserve raw data, dedup and cap at six', () => {
  const service = api(), primary = entry('42', '展示标题')
  const suggestions = Array.from({ length: 10 }, (_, i) => ({ id: String(i), data: `词${i}`, category: 'test' }))
  suggestions[3] = { id: '42', data: '原文（后缀）', category: 'test' }
  suggestions[4].data = suggestions[0].data
  const tags = service.buildSuggestionTags(primary, suggestions)
  assert.equal(tags.length, 6); assert.equal(tags[0].id, '42'); assert.equal(tags[0].data, '原文（后缀）')
  assert.equal(new Set(tags.map(t => t.data)).size, tags.length)
  assert.equal(service.buildSuggestionTags(primary, [])[0].data, '展示标题')
})
function pageSetup() {
  let page
  const calls = [], pending = [], observers = [], events = [], service = api()
  evaluate('pages/search-result/search-result.ts', {
    '../../utils/search-v2': { ...service, fetchSearch: (q, id, options) => { const d = deferred(); calls.push({ q, id, options }); pending.push(d); return d.promise }, fetchSuggestions: async () => [] },
    '../../utils/analytics': { track: (name, props) => events.push({ name, props }), trackPage() {} }, '../../utils/identity': { createRequestId: () => 'request' },
  }, { Page: value => { page = value }, wx: { nextTick: fn => fn() } })
  page.setData = (update, callback) => { Object.assign(page.data, update); callback?.() }
  page.createIntersectionObserver = () => {
    const observer = { disconnected: false, relativeTo() { return this }, observe(selector, callback) { this.selector = selector; this.callback = callback; return this }, disconnect() { this.disconnected = true } }
    observers.push(observer)
    return observer
  }
  Object.assign(page.data, { searchedKeyword: '船', requestId: 'original', primaryCorpusId: 42, direct: [service.normalizeEntry(entry('42'))],
    related: [service.normalizeEntry(entry('1'))], recommended: [service.normalizeEntry(entry('2'))], similarCursor: 'next', recommendedCursor: 'rec',
    suggestionTags: [{ id: '3', data: '船頭', category: 'test' }, { id: '4', data: '船尾', category: 'test' }] })
  return { page, calls, pending, observers, events }
}
const tap = dataset => ({ currentTarget: { dataset } })
test('rapid tag switches ignore stale responses and preserve original semantic context', async () => {
  const { page, calls, pending } = pageSetup()
  const a = page.onSuggestionTap(tap({ id: '3' })), b = page.onSuggestionTap(tap({ id: '4' }))
  pending[1].resolve(response(entry('4'))); await b
  pending[0].resolve(response(entry('3'))); await a
  assert.equal(page.data.direct[0].id, '4'); assert.equal(page.data.primaryCorpusId, 42)
  assert.equal(page.data.searchedKeyword, '船'); assert.equal(page.data.related[0].id, '1'); assert.equal(page.data.recommended[0].id, '2')
  assert.equal(page.data.similarCursor, 'next'); assert.equal(calls[0].options.primaryOnly, true)
})
test('replacing related batch uses request cursor for later recommendation and ignores stale recommendation response', async () => {
  const { page, calls, pending } = pageSetup()
  const stale = page.onLoadMore(tap({ part: 'recommended', replace: true }))
  const more = page.onLoadMore(tap({ part: 'similar', replace: true }))
  pending[1].resolve(response(null, [entry('8'), entry('8')])); await more
  pending[0].resolve(response(null, [], [entry('9')])); await stale
  assert.equal(page.data.related.length, 1); assert.equal(page.data.recommended[0].id, '2')
  assert.equal(page.data.similarPageCursor, 'next'); assert.equal(page.data.similarCursor, 'opaque-next')
  page.data.mediaType = 'audio'
  const rec = page.onLoadMore(tap({ part: 'recommended', replace: true }))
  assert.equal(calls[2].options.similarPageCursor, 'next'); assert.equal(calls[2].options.mediaType, 'audio')
  assert.equal(calls[2].options.primaryCorpusId, 42)
  pending[2].resolve(response(null, [], [entry('7')])); await rec
})
test('detail audio indices refer to original arrays after hidden sections and blocks are filtered', () => {
  const service = api(), item = service.normalizeEntry(entry('1'))
  item.content.sections = [{ jyutping: null, blocks: [] }, { jyutping: null, blocks: [
    { type: 'introduction', text: 'intro', url: null, examples: [] },
    { type: 'audio', text: null, url: 'a.mp3', examples: [] },
    { type: 'example', text: null, url: null, examples: Array.from({ length: 5 }, (_, i) => ({ audioUrl: `${i}.mp3` })) },
  ] }]
  const { buildDetailContent } = evaluate('utils/detail-content.ts', {})
  const view = buildDetailContent(item)
  assert.equal(view.sections[0].sectionIndex, 1); assert.equal(view.sections[0].audioBlockIndex, 1)
  assert.equal(view.sections[0].blocks[0].blockIndex, 2)
  const target = service.findAudioTarget(item, '4.mp3')
  assert.equal(target.sectionIndex, 1); assert.equal(target.blockIndex, 2); assert.equal(target.exampleIndex, 4)
})

test('media changes reset both semantic sections and ignore previous filter responses', async () => {
  const { page, calls, pending } = pageSetup()
  const originalPrimary = page.data.direct[0]
  const audio = page.onMediaFilterTap(tap({ value: 'audio' }))
  assert.equal(page.data.related.length, 0); assert.equal(page.data.recommended.length, 0)
  assert.equal(page.data.recommendedCursor, null); assert.equal(page.data.similarPageCursor, '0')
  assert.equal(calls[0].options.part, undefined)
  assert.equal(calls[0].options.semanticRetry, true); assert.equal(calls[0].options.mediaType, 'audio')
  assert.equal(calls[0].options.primaryCorpusId, 42)
  const text = page.onMediaFilterTap(tap({ value: 'text' }))
  pending[1].resolve(response(null, [entry('8')], [entry('9')])); await text
  pending[0].resolve(response(null, [entry('3')], [entry('4')])); await audio
  assert.equal(page.data.related[0].id, '8'); assert.equal(page.data.recommended[0].id, '9')
  assert.equal(page.data.recommendedCursor, 'rec-next'); assert.equal(page.data.similarPageCursor, '0')
  assert.equal(page.data.direct[0], originalPrimary)
  assert.equal(page.data.requestId, 'original'); assert.equal(page.data.searchedKeyword, '船')
})

test('failed tag selection keeps the displayed primary and permits retry', async () => {
  const { page, calls, pending } = pageSetup()
  const original = page.data.direct[0]
  const first = page.onSuggestionTap(tap({ id: '3' }))
  pending[0].resolve({ ...response(null), sectionStatus: { primary: 'error', semantic: 'idle' } })
  await first
  assert.equal(page.data.direct[0], original)
  assert.ok(page.data.primaryError); assert.equal(page.data.primaryLoading, false)
  const template = fs.readFileSync('apps/search-app/miniprogram/pages/search-result/search-result.wxml', 'utf8')
  assert.match(template, /wx:if="\{\{direct.length && !primaryLoading\}\}"/)
  const retry = page.onSuggestionTap(tap({ id: '3' }))
  assert.equal(calls.length, 2)
  pending[1].resolve(response(entry('3'))); await retry
  assert.equal(page.data.direct[0].id, '3'); assert.equal(page.data.primaryError, '')
})

test('selecting suggestions preserves label order and horizontal position', async () => {
  const { page, pending } = pageSetup()
  page.data.suggestionTags.unshift({ id: '42', data: '船', category: 'test' })
  page.data.suggestionScrollLeft = 250
  const chooseLast = page.onSuggestionTap(tap({ id: '4' }))
  assert.equal(page.data.suggestionTags[0].id, '42'); assert.equal(page.data.suggestionTags[2].id, '4')
  assert.equal(page.data.selectedSuggestionId, '4'); assert.equal(page.data.suggestionScrollLeft, 250)
  assert.equal(page.data.primaryLoading, true)
  const template = fs.readFileSync('apps/search-app/miniprogram/pages/search-result/search-result.wxml', 'utf8')
  assert.match(template, /wx:if="\{\{loading\}\}"[^>]*class="search-skeleton"/)
  assert.match(template, /class="suggestion-skeleton"/)
  pending[0].resolve(response(entry('4'))); await chooseLast
  const chooseOther = page.onSuggestionTap(tap({ id: '3' }))
  assert.equal(page.data.suggestionTags[0].id, '42'); assert.equal(page.data.suggestionTags[1].id, '3')
  pending[1].resolve(response(entry('3'))); await chooseOther
  const chooseOriginal = page.onSuggestionTap(tap({ id: '42' }))
  assert.equal(page.data.suggestionTags[0].id, '42'); assert.equal(page.data.selectedSuggestionId, '42')
  pending[2].resolve(response(entry('42'))); await chooseOriginal
})


test('media filtering retains enough content height to prevent scroll clamping', async () => {
  const { page, pending } = pageSetup()
  page._resultViewportHeight = 600
  page.onResultScroll({ detail: { scrollTop: 900 } })
  const filtering = page.onMediaFilterTap(tap({ value: 'audio' }))
  assert.equal(page.data.resultMinHeight, 1500)
  assert.equal(page.data.modelScrollOffset, 900)
  pending[0].resolve(response(null, [], [])); await filtering
  assert.equal(page.data.resultMinHeight, 1500)
  assert.equal(page.data.direct[0].id, '42')
})


test('a complete new search returns to top and clears the previous scroll-height floor', async () => {
  const { page, pending } = pageSetup()
  page.onResultScroll({ detail: { scrollTop: 900 } })
  page.data.resultMinHeight = 1500
  const searching = page.search('新词', true)
  assert.equal(page.data.modelScrollOffset, 0)
  assert.equal(page.data.resultMinHeight, 0)
  const template = fs.readFileSync('apps/search-app/miniprogram/pages/search-result/search-result.wxml', 'utf8')
  assert.match(template, /scroll-top="\{\{resultScrollTop\}\}"/)
  pending[0].resolve(response(entry('42'))); await searching
  assert.equal(page.data.modelScrollOffset, 0)
})


test('section impressions require actual visibility, deduplicate, and reject disconnected callbacks', () => {
  const { page, observers, events } = pageSetup()
  page.data.primaryStatus = 'success'
  page.reportSections(['primary', 'similar', 'recommended'], 'success')
  assert.equal(events.length, 0)
  assert.equal(observers.length, 3)
  observers[0].callback({ intersectionRatio: 0.5 })
  assert.equal(events.length, 1); assert.equal(events[0].props.section, 'primary')
  observers[1].callback({ intersectionRatio: 0 })
  assert.equal(events.length, 1)
  observers[1].callback({ intersectionRatio: 0.2 })
  observers[1].callback({ intersectionRatio: 0.8 })
  assert.equal(events.length, 2); assert.equal(events[1].props.section, 'similar')
  page.clearSectionObservers()
  observers[2].callback({ intersectionRatio: 1 })
  assert.equal(events.length, 2)
  page.reportSections(['primary', 'similar', 'recommended'], 'success')
  assert.equal(observers.length, 4)
  observers[3].callback({ intersectionRatio: 1 })
  assert.equal(events.length, 3); assert.equal(events[2].props.section, 'recommended')
  assert.equal(events[2].props.page, 0)
})


test('native scrolling does not write a new scroll command', () => {
  const { page } = pageSetup()
  page.onResultScroll({ detail: { scrollTop: 300 } })
  assert.equal(page.data.modelScrollOffset, 300)
  assert.equal(page.data.resultScrollTop, 0)
  page.onResultScroll({ detail: { scrollTop: 650 } })
  assert.equal(page.data.modelScrollOffset, 650)
  assert.equal(page.data.resultScrollTop, 0)
})


test('result cards display every distinct entry pronunciation in order separated by slashes', () => {
  const item = entry('42', '行')
  item.jyutping = 'hang4'
  item.content.sections = ['hang4', 'haang4', 'hong4', 'hang6', null, ' hang4 '].map(jyutping => ({ jyutping, blocks: [] }))
  const normalized = api().normalizeEntry(item)
  assert.equal(normalized.allJyutping, 'hang4 / haang4 / hong4 / hang6')
  assert.equal(normalized.jyutping, 'hang4')
})


test('horizontal native scrolling never writes scroll-left; explicit reset returns it to zero', () => {
  const { page } = pageSetup()
  const updates = []
  page.setData = (update, callback) => { updates.push(update); Object.assign(page.data, update); callback?.() }
  page.onSuggestionScroll({ detail: { scrollLeft: 120 } })
  page.onSuggestionScroll({ detail: { scrollLeft: 240 } })
  assert.equal(updates.length, 0)
  assert.equal(page._suggestionScrollOffset, 240)
  page.resetSuggestionScroll()
  assert.equal(updates[0].suggestionScrollLeft, 240)
  assert.equal(updates[1].suggestionScrollLeft, 0)
  assert.equal(page.data.suggestionScrollLeft, 0)
})
