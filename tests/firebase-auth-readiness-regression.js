'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const net = fs.readFileSync(path.join(root, 'js/net.js'), 'utf8');
const home = fs.readFileSync(path.join(root, 'js/ui/home.js'), 'utf8');

assert.match(net, /GD\.bus\.emit\('firebase-state',\s*\{ available: true, pending: false/);
assert.match(net, /GD\.bus\.emit\('firebase-state',\s*\{ available: false, pending: true/);
assert.match(net, /firebaseAuthError = String\(error && \(error\.code \|\| error\.message\)/);
assert.match(net, /onlineAvailable:\s*\(\) => !!db && !!auth && !!auth\.currentUser/);
assert.match(net, /firebaseStatus:\s*\(\) =>/);
assert.match(home, /GD\.bus\.on\('firebase-state',\s*\(\) =>/);
assert.match(home, /正在連線 Firebase 並完成匿名身分驗證/);
assert.match(home, /正在完成 Firebase 身分驗證並連線房間/);
assert.match(home, /firebaseStatus\.error/);

console.log('Firebase Auth readiness regression: PASS');
