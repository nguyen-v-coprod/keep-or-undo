'use strict';
// Checkpoints: the state of every file an agent changes, before each message, shell commands included.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sandbox, mode } = require('./helpers');
const home = sandbox();
const turns = require('../lib/turns');
const bash = require('../lib/bash');

const proj = path.join(home, 'proj');
fs.mkdirSync(proj, { recursive: true });
const f = (name) => path.join(proj, name);
const tick = () => new Promise((r) => setTimeout(r, 5));

test('a turn per message; the first state of each file in a turn is what a restore goes back to', async () => {
  fs.writeFileSync(f('a.js'), 'A0\n');
  turns.start('s1', 'claude', proj, '<ide_opened_file>The user opened a.js</ide_opened_file> add logging\nplease');
  await tick();
  turns.noteBefore('s1', 'claude', f('a.js'), 'A0\n', 'edit');
  turns.noteAfter('s1', f('a.js'), 'A1\n');
  turns.noteBefore('s1', 'claude', f('a.js'), 'A1\n', 'edit'); // later edit in the same turn: ignored
  turns.noteBefore('s1', 'claude', f('new.js'), null, 'shell'); // created by a command
  turns.noteAfter('s1', f('new.js'), 'N\n');
  await tick();
  turns.start('s1', 'claude', proj, 'refactor');
  await tick();
  turns.noteBefore('s1', 'claude', f('a.js'), 'A1\n', 'edit');
  turns.noteAfter('s1', f('a.js'), 'A2\n');

  const list = turns.list().filter((t) => t.session === 's1');
  assert.strictEqual(list.length, 2);
  assert.strictEqual(list[0].prompt, 'add logging please', 'editor context blocks and line breaks removed');
  assert.strictEqual(list[0].source, 'claude');

  // Back to before message 1: a.js as A0, new.js deleted; the last state the agent left is known.
  let p = turns.plan('s1', list[0].at);
  const byName = Object.fromEntries(p.files.map((x) => [path.basename(x.path), x]));
  assert.strictEqual(byName['a.js'].before, 'A0\n');
  assert.strictEqual(byName['a.js'].after, turns.stateHash('A2\n'));
  assert.strictEqual(byName['new.js'].before, null);
  assert.strictEqual(byName['new.js'].via, 'shell');
  // Back to before message 2: only a.js, as A1.
  p = turns.plan('s1', list[1].at);
  assert.deepStrictEqual(p.files.map((x) => [path.basename(x.path), x.before]), [['a.js', 'A1\n']]);
  // Another session's turns are not part of it.
  assert.deepStrictEqual(turns.plan('other', 0).files, []);
});

test('private, deduplicated, never secrets; off means nothing is saved', () => {
  turns.start('s2', 'codex', proj, 'x');
  turns.noteBefore('s2', 'codex', f('b.js'), 'same\n', 'edit');
  turns.noteBefore('s2', 'codex', f('c.js'), 'same\n', 'edit');
  turns.noteBefore('s2', 'codex', f('.env'), 'TOKEN=1\n', 'edit');
  const blobs = fs.readdirSync(path.join(turns.dir(), 'blobs'));
  assert.strictEqual(blobs.filter((b) => fs.readFileSync(path.join(turns.dir(), 'blobs', b), 'utf8') === 'same\n').length, 1);
  assert.ok(!blobs.some((b) => fs.readFileSync(path.join(turns.dir(), 'blobs', b), 'utf8').includes('TOKEN')));
  const t = turns.list().find((x) => x.session === 's2');
  assert.deepStrictEqual(Object.keys(t.files).map((p) => path.basename(p)).sort(), ['b.js', 'c.js']);
  assert.strictEqual(t.source, 'codex');
  if (process.platform !== 'win32') {
    assert.strictEqual(mode(turns.dir()), 0o700);
    assert.strictEqual(mode(path.join(turns.dir(), 'blobs', blobs[0])) & 0o077, 0);
  }
  turns.setEnabled(false);
  assert.strictEqual(turns.start('s3', 'claude', proj, 'y'), null);
  assert.strictEqual(turns.noteBefore('s3', 'claude', f('d.js'), 'D\n', 'edit'), false);
  turns.setEnabled(true);
  assert.ok(turns.start('s3', 'claude', proj, 'y'));
});

test('shell commands in a git repository: changed, created and deleted files are noted with their earlier content',
  { skip: process.platform === 'win32' }, () => {
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    g('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'kept.txt'), 'v1\n');
    fs.writeFileSync(path.join(repo, 'gone.txt'), 'old\n');
    g('add', '.'); g('commit', '-q', '-m', 'init');
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'untracked before\n'); // differs from git before the command

    turns.start('sh', 'claude', repo, 'run the generator');
    assert.ok(bash.before(repo, 'k1'));
    // The "command": edits, creates (text and binary), deletes.
    fs.writeFileSync(path.join(repo, 'kept.txt'), 'v2\n');
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'changed by the command\n');
    fs.writeFileSync(path.join(repo, 'made.txt'), 'generated\n');
    fs.writeFileSync(path.join(repo, 'made.bin'), Buffer.from([0, 1, 2]));
    fs.unlinkSync(path.join(repo, 'gone.txt'));
    bash.after('k1', 'sh');

    const t = turns.list().find((x) => x.session === 'sh');
    const p = turns.plan('sh', t.at);
    const got = Object.fromEntries(p.files.map((x) => [path.basename(x.path), x.before]));
    assert.deepStrictEqual(got, {
      'kept.txt': 'v1\n', 'dirty.txt': 'untracked before\n', 'made.txt': null, 'made.bin': null, 'gone.txt': 'old\n',
    });
    assert.ok(p.files.every((x) => x.via === 'shell'));
    const kept = p.files.find((x) => x.path.endsWith('kept.txt'));
    assert.strictEqual(kept.after, turns.stateHash('v2\n'), 'the state the command left, to spot later edits');
  });

test('a shell command left running in the background: its later changes are recorded at the session\'s next hook events',
  { skip: process.platform === 'win32' }, () => {
    const store = require('../lib/store');
    const repo = path.join(home, 'bgrepo');
    fs.mkdirSync(repo, { recursive: true });
    const g = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    g('init', '-q', '-b', 'main');
    const r = (n) => path.join(repo, n);
    fs.writeFileSync(r('a.txt'), 'v1\n');
    g('add', '.'); g('commit', '-q', '-m', 'init');
    const hook = (event) => execFileSync(process.execPath, [path.join(__dirname, '..', 'hook', 'capture.js')],
      { input: JSON.stringify({ cwd: repo, ...event }), env: process.env });
    const bg = { session_id: 'bgs', tool_name: 'Bash', tool_use_id: 'bg1', tool_input: { command: 'make watch', run_in_background: true } };
    hook({ ...bg, hook_event_name: 'PreToolUse' });
    hook({ ...bg, hook_event_name: 'PostToolUse' }); // Claude Code reports it as soon as it has started
    assert.strictEqual(store.read(r('a.txt')), null, 'nothing changed yet');

    // Later, while Claude does something else, the command changes files.
    fs.writeFileSync(r('a.txt'), 'v2\n');
    fs.writeFileSync(r('made.txt'), 'generated\n');
    hook({ session_id: 'other', hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
    assert.strictEqual(store.read(r('made.txt')), null, 'another session\'s events don\'t claim it');
    hook({ session_id: 'bgs', hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: r('other.txt') } });
    assert.strictEqual(store.read(r('a.txt')).text, 'v1\n');
    assert.strictEqual(store.read(r('made.txt')).existed, false);

    // The user keeps it; the command changes the file again; seen at the next message, from what was kept.
    store.resolve(r('a.txt'), 'v2\n');
    fs.writeFileSync(r('a.txt'), 'v3\n');
    hook({ session_id: 'bgs', hook_event_name: 'UserPromptSubmit', prompt: 'next' });
    const rec = store.read(r('a.txt'));
    assert.deepStrictEqual({ base: rec.text, resolved: !!rec.resolved }, { base: 'v2\n', resolved: false });
    assert.ok(bash.running().includes(repo), 'the repository is still marked as changing');
  });

test('a command run from a submodule that cds to the top repository (and the other way) is seen in both',
  { skip: process.platform === 'win32' }, () => {
    const store = require('../lib/store');
    const g = (dir, ...args) => execFileSync('git', ['-c', 'protocol.file.allow=always', '-C', dir, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const lib = path.join(home, 'libsrc');
    fs.mkdirSync(lib, { recursive: true });
    g(lib, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(lib, 'lib.c'), 'L1\n');
    g(lib, 'add', '.'); g(lib, 'commit', '-q', '-m', 'lib');
    const top = path.join(home, 'fw');
    fs.mkdirSync(top, { recursive: true });
    g(top, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(top, 'gen.py'), 'print(1)\n');
    g(top, 'add', '.'); g(top, 'commit', '-q', '-m', 'top');
    g(top, 'submodule', 'add', '-q', lib, 'ext/lib');
    g(top, 'commit', '-q', '-m', 'sub');
    const sub = path.join(top, 'ext', 'lib');
    const hook = (event) => execFileSync(process.execPath, [path.join(__dirname, '..', 'hook', 'capture.js')],
      { input: JSON.stringify({ session_id: 'gen', tool_name: 'Bash', ...event }), env: { ...process.env, CLAUDE_PROJECT_DIR: '' } });

    // The shell sits in the submodule; the command goes to the top and runs a generator there.
    const run = { cwd: sub, tool_use_id: 'g1', tool_input: { command: `cd ${top} && python3 gen.py` } };
    hook({ ...run, hook_event_name: 'PreToolUse' });
    fs.mkdirSync(path.join(top, 'out'));
    fs.writeFileSync(path.join(top, 'out', 'generated.h'), '#define X 1\n');
    fs.writeFileSync(path.join(sub, 'lib.c'), 'L2\n');
    hook({ ...run, hook_event_name: 'PostToolUse' });
    const made = store.read(path.join(top, 'out', 'generated.h'));
    assert.ok(made && made.existed === false, 'the generated file in the top repository is new');
    assert.strictEqual(store.read(path.join(sub, 'lib.c')).text, 'L1\n', 'the submodule file, from before');

    // From the top, a command that writes into a submodule.
    store.resolve(path.join(sub, 'lib.c'), 'L2\n');
    const run2 = { cwd: top, tool_use_id: 'g2', tool_input: { command: 'make vendor' } };
    hook({ ...run2, hook_event_name: 'PreToolUse' });
    fs.writeFileSync(path.join(sub, 'lib.c'), 'L3\n');
    hook({ ...run2, hook_event_name: 'PostToolUse' });
    const rec = store.read(path.join(sub, 'lib.c'));
    assert.deepStrictEqual({ base: rec.text, resolved: !!rec.resolved }, { base: 'L2\n', resolved: false });
  });

test('what one message changed in a file can be shown: the content the agent left is saved too', async () => {
  turns.start('sd', 'claude', proj, 'make d');
  await tick();
  turns.noteBefore('sd', 'claude', f('d.js'), 'D0\n', 'edit'); turns.noteAfter('sd', f('d.js'), 'D1\n');
  turns.noteBefore('sd', 'claude', f('e.js'), null, 'shell'); turns.noteAfter('sd', f('e.js'), 'E\n');
  turns.noteBefore('sd', 'claude', f('g.js'), 'G\n', 'shell'); turns.noteAfter('sd', f('g.js'), null);
  const t = turns.list().find((x) => x.session === 'sd');
  assert.deepStrictEqual(turns.turnFile(t, f('d.js')), { before: 'D0\n', after: 'D1\n' });
  assert.deepStrictEqual(turns.turnFile(t, f('e.js')), { before: null, after: 'E\n' }, 'created');
  assert.deepStrictEqual(turns.turnFile(t, f('g.js')), { before: 'G\n', after: null }, 'deleted');
  assert.strictEqual(turns.turnFile(t, f('other.js')), null, 'not changed by that message');

  // A message noted by an older hook (only the hash of the content left): the file as it is now, if it
  // still has that content.
  fs.unlinkSync(path.join(turns.dir(), 'blobs', t.files[f('d.js')].after));
  assert.strictEqual(turns.turnFile(t, f('d.js'), 'D1\n').after, 'D1\n');
  assert.strictEqual(turns.turnFile(t, f('d.js'), 'changed since\n').after, undefined, 'unknown, not guessed');
});

test('prune drops old turns and the contents only they used', () => {
  // s1's turns are 30 days old; the other sessions' are recent.
  const s1 = turns.list().filter((t) => t.session === 's1');
  const oldBlobs = s1.flatMap((t) => Object.values(t.files).map((x) => x.before)).filter(Boolean);
  const recentBlobs = new Set(turns.list().filter((t) => t.session !== 's1').flatMap((t) => Object.values(t.files).flatMap((x) => [x.before, x.after])).filter(Boolean)
    .filter((b) => turns.blob(b) !== undefined)); // (one was removed on purpose above)
  const file = fs.readdirSync(turns.dir()).filter((n) => n.startsWith('s-')).map((n) => path.join(turns.dir(), n))
    .find((p) => JSON.parse(fs.readFileSync(p, 'utf8')).session === 's1');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const t of data.turns) t.at = Date.now() - 30 * 24 * 60 * 60 * 1000;
  fs.writeFileSync(file, JSON.stringify(data));
  const blobs = path.join(turns.dir(), 'blobs');
  const old = Date.now() / 1000 - 3600; // not written moments ago
  for (const b of fs.readdirSync(blobs)) fs.utimesSync(path.join(blobs, b), old, old);
  turns.prune();
  assert.ok(!fs.existsSync(file), 'a session with only old turns is removed');
  for (const b of oldBlobs) if (!recentBlobs.has(b)) assert.strictEqual(turns.blob(b), undefined, 'its contents too');
  for (const b of recentBlobs) assert.ok(turns.blob(b) !== undefined, 'contents still used are kept');
  assert.ok(turns.list().length > 0);
});
