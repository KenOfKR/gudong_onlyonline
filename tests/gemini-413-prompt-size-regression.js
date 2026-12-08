'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const values = new Map();
const store = {
  get(key, fallback) { return values.has(key) ? values.get(key) : fallback; },
  set(key, value) { values.set(key, value); },
  keys(prefix = '') { return [...values.keys()].filter(key => String(key).startsWith(prefix)); },
  remove(key) { values.delete(key); }
};
const gd = { store };
const requests = [];
const context = {
  window: { GD: gd },
  console: { warn() {}, error() {}, info() {}, log() {} },
  fetch: async (url, options) => {
    requests.push({ url, body: options.body });
    return {
      status: 413,
      ok: false,
      headers: { get: () => null },
      text: async () => 'Request body exceeds proxy limit'
    };
  },
  AbortController,
  TextEncoder,
  setTimeout,
  clearTimeout,
  unescape,
  encodeURIComponent,
  JSON,
  Date,
  Math,
  Number,
  String,
  Array,
  Object,
  Map,
  Set,
  Promise,
  RegExp
};

vm.runInNewContext(fs.readFileSync(path.join(root, 'js/config.js'), 'utf8'), context, { filename: 'config.js' });
vm.runInNewContext(fs.readFileSync(path.join(root, 'js/bot/gemini.js'), 'utf8'), context, { filename: 'gemini.js' });

(async () => {
  gd.Gemini.setUsageContext({ gameId: '413-regression', purpose: 'speech', botId: 'bot-test' });
  const result = await gd.Gemini.generate('測試用 prompt', {
    models: ['model-primary', 'model-fallback'],
    maxAttempts: 2
  });

  assert.strictEqual(result, null, 'HTTP 413 must not return generated text');
  assert.strictEqual(requests.length, 1, 'HTTP 413 must stop model fallback for the same oversized request');
  assert.strictEqual(gd.Gemini.state.lastAttempts, 1, 'one HTTP request should be recorded');
  assert(gd.Gemini.state.lastRequestBytes > 0, 'the UTF-8 request-body size should be measured');
  assert(gd.Gemini.state.lastError.includes('HTTP 413'), 'the failure should identify HTTP 413');
  assert(gd.Gemini.state.lastError.includes(String(gd.Gemini.state.lastRequestBytes)), 'the failure should report request bytes');
  assert(gd.Gemini.state.lastError.includes('Request body exceeds proxy limit'), 'the proxy response body should be retained');
  gd.Gemini.setUsageContext(null);

  console.log('Gemini HTTP 413 regression PASS: request bytes measured, response detail retained, no fallback retry.');
})().catch(error => {
  console.error(error && error.stack || error);
  process.exitCode = 1;
});
