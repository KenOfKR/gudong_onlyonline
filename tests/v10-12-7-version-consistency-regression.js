'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const currentVersion = '10.12.7';
const previousVersion = ['10', '12', '6'].join('.');
const historicalFiles = new Set(['CHANGELOG-v' + previousVersion + '.md']);
const textExtensions = new Set([
  '.js', '.mjs', '.cjs', '.json', '.md', '.txt', '.html', '.css',
  '.yml', '.yaml', '.toml', '.xml', '.rules', '.sh', '.properties'
]);

function walk(directory, files = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' ||
        entry.name === '.firebase' || entry.name === 'coverage' ||
        entry.name === 'dist') continue;
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(absolute, files);
    else if (textExtensions.has(path.extname(entry.name).toLowerCase())) files.push(absolute);
  }
  return files;
}

const staleReferences = [];
for (const absolute of walk(root)) {
  const relative = path.relative(root, absolute).replaceAll(path.sep, '/');
  if (historicalFiles.has(relative) || relative === 'tests/v10-12-7-version-consistency-regression.js' ||
      relative === 'tests/v10-12-1-version-guard-regression.js') continue;
  const content = fs.readFileSync(absolute, 'utf8');
  const normalizedContent = content.replaceAll(String.fromCharCode(92) + '.', '.');
  if (normalizedContent.includes(previousVersion)) staleReferences.push(relative);
}
assert.deepEqual(staleReferences, [],
  'no current source, test, fixture, or document may retain the previous release version');

const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');
const workerSource = read('workers/room-auth/src/index.js');
const workerDeployWorkflow = read('.github/workflows/room-auth-worker.yml');
assert.ok(workerSource.includes("buildSha: String(env.WORKER_BUILD_SHA || 'unknown')"),
  'Worker /health must expose the deployed source build SHA');
assert.ok(workerSource.includes("clientVersion: String(env.CLIENT_VERSION || 'unknown')"),
  'Worker /health must expose the frontend release version');
assert.ok(workerDeployWorkflow.includes('WORKER_BUILD_SHA:${{ github.sha }}'),
  'Worker deployment must stamp the exact source SHA');
assert.ok(workerDeployWorkflow.includes('CLIENT_VERSION:${{ steps.release_version.outputs.version }}'),
  'Worker deployment must stamp the frontend version from VERSION.txt');
assert.ok(workerDeployWorkflow.includes("tr -d '[:space:]' < VERSION.txt"),
  'Worker deployment version must be read from the frontend VERSION.txt');
assert.ok(workerDeployWorkflow.includes('Verify deployed Worker health identity'),
  'deployment must verify the live Worker /health build SHA and frontend version after publish');
assert.ok(workerDeployWorkflow.includes('https://kenofkr.github.io/gudong_onlyonline/VERSION.txt'),
  'deployment must compare the live frontend release marker with Worker /health');


assert.equal(read('VERSION.txt').trim(), currentVersion);
assert.equal(JSON.parse(read('VERSION.json')).version, currentVersion);
assert.ok(read('js/config.js').includes("VERSION: '" + currentVersion + "'"));
assert.ok(read('index.html').includes('v' + currentVersion));
assert.ok(read('package.json').includes('"version": "' + currentVersion + '"'));
assert.ok(read('package-lock.json').includes('"version": "' + currentVersion + '"'));
assert.ok(read('sw.js').includes("CACHE_VERSION = 'gudong-v" + currentVersion + "-shell'"));

const indexVersions = Array.from(read('index.html').matchAll(/\?v=([0-9]+\.[0-9]+\.[0-9]+)/g),
  match => match[1]);
assert.ok(indexVersions.length > 0 && indexVersions.every(version => version === currentVersion),
  'every index.html content-versioned asset URL must use the current release');
const swVersions = Array.from(read('sw.js').matchAll(/\?v=([0-9]+\.[0-9]+\.[0-9]+)/g),
  match => match[1]);
assert.ok(swVersions.length > 0 && swVersions.every(version => version === currentVersion),
  'every Service Worker content-versioned asset URL must use the current release');

const historical = read('CHANGELOG-v' + previousVersion + '.md');
assert.match(historical, /^# v10\.12\.6/m,
  'the prior release changelog remains intact as a historical record');
console.log('v10.12.7 release consistency: PASS; scanned current text files; historical CHANGELOG-v' + previousVersion + '.md preserved.');
