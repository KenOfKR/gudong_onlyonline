'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rulesPath = path.join(__dirname, '..', 'FIRESTORE-RULES-v10.11.6-COMPLETE.rules');
const rules = fs.readFileSync(rulesPath, 'utf8');

assert.match(rules, /function seatPath\(roomDocId, playerId\)[\s\S]*?generations\/\$\(get\(securityPath\(roomDocId\)\)\.data\.generation\)\/seats/);
assert.match(rules, /function uidPath\(roomDocId, uid\)[\s\S]*?generations\/\$\(get\(securityPath\(roomDocId\)\)\.data\.generation\)\/uids/);
assert.match(rules, /: \/databases\/\$\(database\)\/documents\/GudongRoomSecurity\/\$\(roomDocId\)\/seats\/\$\(playerId\)/);
assert.match(rules, /: \/databases\/\$\(database\)\/documents\/GudongRoomSecurity\/\$\(roomDocId\)\/uids\/\$\(uid\)/);

const generationBlock = rules.match(/match \/generations\/\{generation\} \{([\s\S]*?)\/\/ Two immutable documents/);
assert.ok(generationBlock, 'generation-scoped rules block must exist');
assert.match(generationBlock[1], /match \/seats\/\{playerId\}[\s\S]*?allow get:[\s\S]*?isOwnSeat\(roomDocId, playerId\)/);
assert.match(generationBlock[1], /match \/uids\/\{uid\}[\s\S]*?allow get:[\s\S]*?uid == request\.auth\.uid/);
assert.match(generationBlock[1], /allow create, update, delete: if false/);
assert.match(generationBlock[1], /allow list: if false/);

const identityBlock = rules.match(/function isBoundIdentity\(roomDocId, playerId, uid\) \{([\s\S]*?)function isBoundRoomPlayer/);
assert.ok(identityBlock, 'vote identity helper must exist');
assert.match(identityBlock[1], /trustedActiveBinding\(roomDocId, playerId, uid\)/);
assert.doesNotMatch(identityBlock[1], /seatPath|uidPath/, 'vote identity authorization must use the Admin-only Root mapping');

const userBlock = rules.match(/function isBoundRoomUser\(roomDocId\) \{([\s\S]*?)function isOwnSeat/);
assert.ok(userBlock, 'vote user helper must exist');
assert.match(userBlock[1], /trustedRoomUserBinding\(roomDocId, request\.auth\.uid\)/);
assert.doesNotMatch(userBlock[1], /seatPath|uidPath/, 'vote user authorization must not depend on secondary generation paths');

assert.match(rules, /function trustedActiveBinding\(roomDocId, playerId, uid\)/);
assert.match(rules, /rootData\.activeBindings\[playerId\] == uid/);
assert.match(rules, /function trustedRoomUserBinding\(roomDocId, uid\)/);
assert.match(rules, /ids\.size\(\) <= 8/);
assert.match(rules, /ids\\.size\\(\\) >= 1/);
assert.match(rules, /ids\\.size\\(\\) > 0 && trustedActiveBindingForUser/);
assert.match(rules, /\\|\\| \\(ids\\.size\\(\\) > 7 && trustedActiveBindingForUser/);
assert.match(rules, /trustedActiveBindingForUser\(rootData, room, ids\[7\], uid\)/);
assert.match(rules, /function isOwnSeat\(roomDocId, playerId\)[\s\S]*?uidPath\(roomDocId, request\.auth\.uid\)/);
console.log('generation-scoped Firestore rules static regression PASS');
