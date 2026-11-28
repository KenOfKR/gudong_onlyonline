'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const scripts = [
  'v10-10-2-information-privacy-regression.js',
  'v10-10-2-seat-reclaim-regression.js',
  'v10-10-2-net-rejoin-regression.js',
  'v10-10-2-claims-attribution-regression.js',
  'v10-10-3-gemini-required-speech-regression.js',
  'v10-10-4-concurrent-voting-regression.js'
];
let failed = false;
for (const script of scripts) {
  const result = spawnSync(process.execPath, [path.join(__dirname, script)], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 60000,
    maxBuffer: 8 * 1024 * 1024, env: { ...process.env }
  });
  process.stdout.write(result.stdout || '');
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) failed = true;
}
if (failed) {
  console.error('v10.10.4 targeted regression suite: FAIL');
  process.exitCode = 1;
} else {
  console.log(`v10.10.4 targeted regression suite: PASS ${scripts.length}/${scripts.length}, FAIL 0`);
}
