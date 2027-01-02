'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'js/room-security.js'), 'utf8');

const activationStart = source.indexOf('  Security.activateOwnSeat = async room => {');
const activationEnd = source.indexOf('  // Stop this player\'s Seat/UID listeners', activationStart);
assert(activationStart >= 0 && activationEnd > activationStart,
  'activateOwnSeat must remain a separately testable lifecycle step');
const activation = source.slice(activationStart, activationEnd);
assert(activation.includes("await refreshOwnSeatAuthorization(room)"),
  'successful Worker activation must force a server-confirmed Root refresh before returning');

const refreshStart = source.indexOf('  async function refreshOwnSeatAuthorization(room, attempts = 6, requireGameMatch = false) {');
const refreshEnd = source.indexOf('  async function syncSeatBindings(room) {', refreshStart);
assert(refreshStart >= 0 && refreshEnd > refreshStart,
  'post-activation authorization refresh helper must exist');
const refresh = source.slice(refreshStart, refreshEnd);
assert(refresh.includes("rootRef(room).get({ source: 'server' })"),
  'Root refresh must bypass Firestore local cache');
assert(refresh.includes('activePlayerIds') && refresh.includes('activeBindings'),
  'fresh Root must confirm both active player ID and Firebase UID binding');
assert(refresh.includes('for (let attempt = 0; attempt < attempts; attempt++)'),
  'Root propagation must receive bounded retries');
assert(refresh.includes('throw new Error('),
  'refresh must fail closed when trusted authorization cannot be confirmed');

const registerStart = source.indexOf('  async function registerOwnSeat(room) {');
const registerEnd = source.indexOf('  async function syncSeatBindings(room) {', registerStart);
const register = source.slice(registerStart, registerEnd);
assert(register.includes("seatRef.get({ source: 'server' })") &&
  register.includes("uidRef.get({ source: 'server' })"),
  'Seat and UID verification must bypass stale local cache');

const afterJoinStart = source.indexOf('    async afterJoin(room, options = {}) {');
const afterJoinEnd = source.indexOf('    registerOwnSeat,', afterJoinStart);
const afterJoin = source.slice(afterJoinStart, afterJoinEnd);
assert(afterJoin.includes('await refreshOwnSeatAuthorization(room, 6, true)'),
  'afterJoin must refresh trusted Root before checking own Seat/UID');
assert(afterJoin.indexOf('await refreshOwnSeatAuthorization(room, 6, true)') <
  afterJoin.indexOf('await registerOwnSeat(room)'),
  'fresh Root must be installed before Seat/UID verification');

console.log('PASS post-activation authorization refresh regression: server Root, bounded retry, server Seat/UID, afterJoin ordering');
