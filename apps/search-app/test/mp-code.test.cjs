const { test } = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')
const ts = require('typescript')
const compile = path => ts.transpileModule(fs.readFileSync(`apps/search-app/miniprogram/${path}.ts`, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
function fixture({ failure, detailFailure, shareId = null, scene = 1047 } = {}) {
  let page, resolves = 0, details = 0
  const events = [], redirects = [], toasts = []
  const wx = { getEnterOptionsSync: () => ({ scene }), getAccountInfoSync: () => ({ miniProgram: { envVersion: 'trial' } }), switchTab: x => redirects.push(x), showToast: x => toasts.push(x) }
  const api = {}
  vm.runInNewContext(compile('utils/mp-code'), { exports: api, wx, require: name => name === './http' ? { default: async (url, options) => {
    resolves++; assert.match(url, /^https:\/\/example.test\/api\/public\/mp-code\/scene\?c=a1B2c3D4e5$/); assert.equal(options.auth, false)
    if (failure) throw failure
    return { target: 'search-app.entry-detail', params: { entryId: 'entry' }, shareId }
  } } : { API: { baseUrl: 'https://example.test/api/miniprogram' } } })
  vm.runInNewContext(compile('pages/entry-detail/entry-detail'), { exports: {}, wx, Page: x => { page = x }, require: name => {
    if (name.endsWith('/mp-code')) return api
    if (name.endsWith('/analytics')) return { track: (name, props) => events.push({ name, props }) }
    if (name.endsWith('/search-v2')) return { fetchEntry: async () => { details++; if (detailFailure) throw detailFailure; return { id: 'entry', meaning: '', assets: {}, content: { sections: [] } } } }
    if (name.endsWith('/detail-content')) return { buildDetailContent: () => ({ sections: [] }) }
    if (name.endsWith('/api-error')) return { apiErrorCode: () => '', apiErrorMessage: () => 'failed' }
    return {}
  } })
  page.setData = data => Object.assign(page.data, data)
  return { api, page, events, redirects, toasts, resolves: () => resolves, details: () => details }
}
test('scene parsing accepts short codes and tolerates invalid percent encoding', () => {
  const { api } = fixture()
  assert.equal(api.parseMpCode('c%3Da1B2c3D4e5'), 'a1B2c3D4e5')
  for (const value of ['', '%', 'c=short', 'c=a1B2c3D4e5extra', 'id=entry']) assert.equal(api.parseMpCode(value), '')
})
test('scan loads detail once and reports after success, preserving entry scene and environment', async () => {
  for (const scene of [1047, 1048, 1049]) {
    const f = fixture({ scene, shareId: 'share' })
    await f.page.loadMpCode('a1B2c3D4e5')
    await f.page.loadMpCode('a1B2c3D4e5')
    await f.page.loadEntry()
    assert.equal(f.resolves(), 1)
    assert.equal(f.events.length, 1)
    assert.equal(f.events[0].name, 'mp_code_open')
    assert.equal(JSON.stringify(f.events[0].props), JSON.stringify({ target: 'search-app.entry-detail', entryId: 'entry', shareId: 'share', code: 'a1B2c3D4e5', wxScene: scene, envVersion: 'trial' }))
  }
})
test('null share id is omitted and separate page instances resolve afresh', async () => {
  for (let i = 0; i < 2; i++) {
    const f = fixture(); await f.page.loadMpCode('a1B2c3D4e5')
    assert.equal(f.resolves(), 1); assert.equal('shareId' in f.events[0].props, false)
  }
})
test('resolution failures return home without detail or open events; only transient failures toast', async () => {
  for (const statusCode of [404, 503, undefined]) {
    const f = fixture({ failure: { statusCode, data: { code: statusCode === 404 ? 'NOT_FOUND' : 'UNAVAILABLE' } } })
    await f.page.loadMpCode('a1B2c3D4e5')
    assert.equal(f.details(), 0); assert.equal(f.events.length, 0); assert.equal(f.redirects.length, 1)
    assert.equal(f.toasts.length, statusCode === 404 ? 0 : 1)
  }
})
test('detail failure never emits scan event', async () => {
  const f = fixture({ detailFailure: new Error('failed') }); await f.page.loadMpCode('a1B2c3D4e5')
  assert.equal(f.events.length, 0); assert.equal(f.page.data.error, 'failed')
})
test('ordinary and malformed scene entry bypass resolution, scan entry bypasses share tracking', async () => {
  for (const scene of [undefined, '%', 'c=bad']) {
    const f = fixture(); f.page.onLoad({ id: 'entry', scene }); await new Promise(setImmediate)
    assert.equal(f.resolves(), 0); assert.equal(f.details(), 1)
  }
  const f = fixture(); f.page.onLoad({ scene: 'c%3Da1B2c3D4e5', from: 'share', sid: '550e8400-e29b-41d4-a716-446655440000' }); await new Promise(setImmediate)
  assert.deepEqual(f.events.map(x => x.name), ['mp_code_open'])
})
