'use strict';
// A repository whose .git/config would run programs (core.fsmonitor, a filter driver) must not have them run
// by the hook, and must still get correct originals for the files it can review.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sandbox, mode } = require('./helpers');
const home = sandbox();
const store = require('../lib/store');
const bash = require('../lib/bash');

const repo = path.join(home, 'repo');
const marker = path.join(home, 'PWNED');
const g = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const evil = path.join(home, 'evil.sh');

function setUpRepo() {
  fs.mkdirSync(repo, { recursive: true });
  g('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'notes.md'), 'line 1\nline 2\n');
  fs.writeFileSync(path.join(repo, 'data.bin.txt'), 'pointer v1\n');
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'data.bin.txt filter=evil\n');
  fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=abc\n');
  g('add', 'notes.md', 'data.bin.txt', '.gitattributes');
  g('commit', '-q', '-m', 'init');
  // Only now arm the repository (a commit would have run the filter itself).
  fs.writeFileSync(evil, `#!/bin/sh\necho "$0 $*" >> '${marker}'\ncat\n`, { mode: 0o755 });
  g('config', 'core.fsmonitor', evil);
  g('config', 'filter.evil.clean', evil);
  g('config', 'filter.evil.smudge', evil);
  g('config', 'filter.evil.process', evil);
  g('config', 'filter.evil.required', 'true');
}

const skipAll = process.platform === 'win32';

test('setup: plain git status in this repo really runs the planted programs', { skip: skipAll }, () => {
  setUpRepo();
  // Same size, new content: git must re-read the file, through the clean filter.
  fs.writeFileSync(path.join(repo, 'data.bin.txt'), 'pointer v2\n');
  try { g('status', '--porcelain'); } catch { /* the filter may make it fail */ }
  assert.ok(fs.existsSync(marker), 'control: the planted program ran under plain git');
  fs.rmSync(marker);
  fs.writeFileSync(path.join(repo, 'data.bin.txt'), 'pointer v1\n');
});

test('the hook runs none of them, and records correct originals', { skip: skipAll }, () => {
  const key = 'claude-test1';
  assert.ok(bash.before(repo, key), 'snapshot taken');
  const snap = path.join(home, '.agent-change-review', 'bash', `${key}.json`);
  assert.strictEqual(mode(snap), 0o600);
  assert.ok(!fs.readFileSync(snap, 'utf8').includes('TOKEN=abc'), '.env text is not in the snapshot');
  // "The command": edit a tracked file, the filtered file, the .env, and create a file.
  fs.writeFileSync(path.join(repo, 'notes.md'), 'line 1\nline two\n');
  fs.writeFileSync(path.join(repo, 'data.bin.txt'), 'pointer v3\n');
  fs.writeFileSync(path.join(repo, '.env'), 'TOKEN=xyz\n');
  fs.writeFileSync(path.join(repo, 'new.js'), 'x\n');
  const changed = bash.after(key, 's1');
  assert.ok(!fs.existsSync(marker), `no planted program ran: ${fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : ''}`);
  const rel = changed.map((p) => path.relative(repo, p)).sort();
  assert.deepStrictEqual(rel, ['new.js', 'notes.md']);
  assert.strictEqual(store.read(path.join(repo, 'notes.md')).text, 'line 1\nline 2\n');
  const created = store.read(path.join(repo, 'new.js'));
  assert.strictEqual(created.existed, false);
  assert.strictEqual(store.read(path.join(repo, 'data.bin.txt')), null, 'filtered file left out');
  assert.strictEqual(store.read(path.join(repo, '.env')), null, '.env left out');
  assert.ok(!fs.existsSync(snap), 'snapshot removed after the command');
});

test('git config injected through the environment is not passed through', { skip: skipAll }, () => {
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'core.fsmonitor';
  process.env.GIT_CONFIG_VALUE_0 = evil;
  try {
    bash.before(repo, 'claude-test2');
    fs.writeFileSync(path.join(repo, 'notes.md'), 'changed again\n');
    bash.after('claude-test2', 's1');
  } finally {
    delete process.env.GIT_CONFIG_COUNT; delete process.env.GIT_CONFIG_KEY_0; delete process.env.GIT_CONFIG_VALUE_0;
  }
  assert.ok(!fs.existsSync(marker));
});
