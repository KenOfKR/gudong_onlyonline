'use strict';

// Runs, against ONE Firestore emulator started from firebase.merged-rules.json:
//   1. the v1 merged-rules suite
//   2. the unchanged v2 vote-rules suite (tests/firestore-rules-v10.11.7-emulator.js)
//      replayed on the merged rules file through GD_RULES_FILE.
// Requires firebase-tools (devDependency) and Java; run in CI or locally with network.

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.join(__dirname, '..');
const rulesFile = path.join(root, 'candidate-rules', 'firestore.merged-v1-v2.rules');
const env = Object.assign({}, process.env, { GD_RULES_FILE: rulesFile });

let failures = 0;

function run(label, project, script) {
  console.log('\n=== ' + label + ' ===');
  const result = spawnSync('npx', [
    'firebase', 'emulators:exec', '--config', 'firebase.merged-rules.json',
    '--only', 'firestore', '--project', project, 'node ' + script
  ], { cwd: root, env, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) {
    console.error('FAILED: ' + label);
    failures += 1;
  }
}

run('v1 merged rules (new)', 'demo-gudong-merged-v1-rules', 'tests/firestore-rules-merged-v1-emulator.js');
run('v2 vote rules replayed on merged file', 'demo-gudong-vote-rules', 'tests/firestore-rules-v10.11.7-emulator.js');
// Both suites always run so one failure never hides the other's result.
if (failures) {
  console.error('\nmerged-rules suite: ' + failures + ' step(s) failed');
  process.exit(1);
}
console.log('\nmerged-rules suite: all steps passed');
