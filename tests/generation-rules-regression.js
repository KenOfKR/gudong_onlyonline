'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rulesPath = path.join(__dirname, '..', 'FIRESTORE-RULES-v10.11.5-COMPLETE.rules');
const rules = fs.readFileSync(rulesPath, 'utf8');

assert.match(rules, /function seatPath\(roomDocId, playerId\)[\s\S]*?generations\/\$\(get\(securityPath\(roomDocId\)\)\.data\.generation\)\/seats/);
assert.match(rules, /function uidPath\(roomDocId, uid\)[\s\S]*?generations\/\$\(get\(securityPath\(roomDocId\)\)\.data\.generation\)\/uids/);
assert.match(rules, /: \/databases\/\$\(database\)\/documents\/GudongRoomSecurity\/\$\(roomDocId\)\/seats\/\$\(playerId\)/);
assert.match(rules, /: \/databases\/\$\(database\)\/documents\/GudongRoomSecurity\/\$\(roomDocId\)\/uids\/\$\(uid\)/);

const generationBlock = rules.match(/match \/generations\/\{generation\} \{([\s\S]*?)\n      \}\n\n      \/\/ Two immutable documents/);
assert.ok(generationBlock, 'generation-scoped rules block must exist');
assert.match(generationBlock[1], /match \/seats\/\{playerId\}[\s\S]*?allow get:[\s\S]*?isOwnSeat\(roomDocId, playerId\)/);
assert.match(generationBlock[1], /match \/uids\/\{uid\}[\s\S]*?allow get:[\s\S]*?uid == request\.auth\.uid/);
assert.match(generationBlock[1], /allow create, update, delete: if false/);
assert.match(generationBlock[1], /allow list: if false/);

assert.match(rules, /data\.get\('generation', ''\) == get\(securityPath\(roomDocId\)\)\.data\.get\('generation', ''\)/);
console.log('generation-scoped Firestore rules static regression PASS');
