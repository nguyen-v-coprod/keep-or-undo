'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { sandbox, mode } = require('./helpers');
const home = sandbox();
const store = require('../lib/store');

const work = path.join(home, 'proj');
fs.mkdirSync(work, { recursive: true });

test('records are private: dir 0700, file 0600', { skip: process.platform === 'win32' }, () => {
  const f = path.join(work, 'a.js');
  fs.writeFileSync(f, 'one\n');
  assert.ok(store.capture(f));
  assert.strictEqual(store.storeDir(), path.join(home, '.agent-change-review', 'baselines'));
  assert.strictEqual(mode(store.storeDir()), 0o700);
  assert.strictEqual(mode(store.recordPath(f)), 0o600);
  assert.strictEqual(store.read(f).text, 'one\n');
});

test('an existing world-readable store dir is tightened', { skip: process.platform === 'win32' }, () => {
  fs.chmodSync(store.storeDir(), 0o755);
  store.capture(path.join(work, 'new-file.js'));
  assert.strictEqual(mode(store.storeDir()), 0o700);
});

test('sensitive files are never recorded', () => {
  const names = ['.env', '.env.local', 'server.key', 'cert.pem', 'id_rsa', 'id_ed25519', '.npmrc', 'credentials',
    'secrets.yaml', 'prod.tfvars', 'terraform.tfstate', 'service-account-prod.json', path.join('.ssh', 'config'),
    path.join('.aws', 'credentials')];
  for (const n of names) {
    const f = path.join(work, n);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'SECRET=1\n');
    assert.strictEqual(store.capture(f), false, n);
    assert.strictEqual(store.read(f), null, n);
  }
  const all = store.all().map((r) => r.text).join('');
  assert.ok(!all.includes('SECRET'), 'no secret text in any record');
  for (const ok of ['env.js', 'keys.ts', 'README.md', 'id_rsa.pub', 'environment.yml']) assert.strictEqual(store.isSensitive(ok), false, ok);
});

test('a planted record pointing elsewhere is ignored', () => {
  const victim = path.join(home, 'victim.txt');
  fs.writeFileSync(victim, 'important\n');
  // Stored under a name that is not the hash of its path.
  fs.writeFileSync(path.join(store.storeDir(), '0'.repeat(32) + '.json'),
    JSON.stringify({ path: victim, existed: true, text: 'pwned', resolved: false, capturedAt: new Date().toISOString() }));
  assert.ok(!store.all().some((r) => r.path === victim));
  assert.strictEqual(store.read(victim), null);
  // Stored under the victim's hash but naming another path: read() refuses it too.
  fs.writeFileSync(store.recordPath(victim), JSON.stringify({ path: '/etc/passwd', existed: true, text: 'x' }));
  assert.strictEqual(store.read(victim), null);
  assert.ok(!store.all().some((r) => r.path === '/etc/passwd'));
});

test('prune drops old resolved (7d) and unresolved (30d) records, stale snapshots and junk', () => {
  const dir = store.storeDir();
  const day = 86400000;
  const mk = (name, extra) => {
    const f = path.join(work, name);
    store.write({ path: store.normalize(f), existed: true, text: 'x', session: null, ...extra });
    return f;
  };
  const oldResolved = mk('r-old.js', { resolved: true, resolvedAt: new Date(Date.now() - 8 * day).toISOString(), capturedAt: new Date(Date.now() - 9 * day).toISOString() });
  const newResolved = mk('r-new.js', { resolved: true, resolvedAt: new Date().toISOString(), capturedAt: new Date().toISOString() });
  const oldOpen = mk('u-old.js', { resolved: false, capturedAt: new Date(Date.now() - 31 * day).toISOString() });
  const newOpen = mk('u-new.js', { resolved: false, capturedAt: new Date(Date.now() - 29 * day).toISOString() });
  const snap = path.join(path.dirname(dir), 'bash', 'claude-x.json');
  store.writeAtomic(snap, '{}');
  const past = new Date(Date.now() - 2 * 3600000);
  fs.utimesSync(snap, past, past);
  const junk = path.join(dir, '1'.repeat(32) + '.json');
  fs.writeFileSync(junk, 'not json');
  fs.utimesSync(junk, past, past);
  store.prune(7);
  assert.strictEqual(store.read(oldResolved), null);
  assert.ok(store.read(newResolved));
  assert.strictEqual(store.read(oldOpen), null);
  assert.ok(store.read(newOpen));
  assert.ok(!fs.existsSync(snap));
  assert.ok(!fs.existsSync(junk));
});
