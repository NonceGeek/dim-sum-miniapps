const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')

test('App lifecycle restores credentials before getApp is registered and keeps the actual globalData', () => {
  const platform = { getStorageSync: key => ({ accessToken: 'test-access', refreshToken: 'test-refresh', userInfo: { id: 'test' } })[key] }
  const shared = { exports: {} }
  vm.runInNewContext(fs.readFileSync('packages/auth/miniprogram/index.js', 'utf8'), { module: shared, wx: platform })
  let app
  const exports = {}
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/search-app/miniprogram/utils/auth.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports, getApp: () => app, require: name => name === '@dim-sum/auth' ? shared.exports : name === '../config/api' ? { API: { authBaseUrl: 'https://example.test', miniprogramApp: 'test' } } : {},
  })
  const data = { accessToken: '', refreshToken: '' }
  assert.doesNotThrow(() => exports.restoreLoginState(data))
  assert.equal(data.accessToken, 'test-access')
  assert.equal(exports.auth.getAccessToken(), 'test-access')
  app = { globalData: data }
  data.accessToken = 'updated-test-access'
  assert.equal(exports.auth.getAccessToken(), 'updated-test-access')
})
