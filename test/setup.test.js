'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { sandbox, mode } = require('./helpers');
const home = sandbox();
const claude = require('../hook/setup');
const codex = require('../hook/codex/setup');

const settingsFile = path.join(home, '.claude', 'settings.json');
const hooksFile = path.join(home, '.codex', 'hooks.json');

test('nothing is installed until install() is called', () => {
  assert.deepStrictEqual(claude.status(), { installed: false, copy: 'missing' });
  const p = claude.plan();
  assert.strictEqual(p.plans[0].entries.length, 9);
  assert.ok(!fs.existsSync(settingsFile), 'plan() wrote nothing');
  assert.ok(!fs.existsSync(path.join(home, '.agent-change-review')));
});

test('Claude Code: installs hooks only, no rule, no Stop hook, keeps other settings', () => {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
  const mine = { type: 'command', command: 'echo mine' };
  fs.writeFileSync(settingsFile, JSON.stringify({ model: 'x', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [mine] }] } }));
  const { added } = claude.install();
  assert.strictEqual(added[settingsFile], 9);
  // The prompt-time note (which changes the user kept / undid): one entry, no matcher.
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).hooks.UserPromptSubmit.map((e) => Object.keys(e).sort()), [['hooks']]);
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.strictEqual(s.model, 'x');
  assert.ok(!s.hooks.Stop, 'no Stop hook');
  assert.ok(s.hooks.PreToolUse.some((e) => e.hooks.some((h) => h.command === 'echo mine')));
  assert.ok(!fs.existsSync(path.join(home, '.claude', 'rules')), 'no rules folder');
  assert.ok(fs.existsSync(settingsFile + '.bak'));
  const cmd = s.hooks.PreToolUse.find((e) => e.matcher === 'Edit|Write|MultiEdit|NotebookEdit').hooks[0].command;
  assert.strictEqual(cmd, process.platform === 'win32'
    ? `node "${path.join(home, '.agent-change-review', 'hook', 'capture.js')}"`
    : `sh '${path.join(home, '.agent-change-review', 'hook', 'capture.sh')}'`);
  if (process.platform !== 'win32') assert.strictEqual(mode(path.join(home, '.agent-change-review', 'hook')), 0o700);
  assert.deepStrictEqual(claude.status(), { installed: true, copy: 'current' });
  assert.strictEqual(claude.install().added[settingsFile], 0, 'idempotent');
});

test('without Node.js on the PATH (a dev container), the hook runs with the Node.js VS Code\'s server ships',
  { skip: process.platform === 'win32' }, () => {
    const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    const cmd = s.hooks.PreToolUse.find((e) => e.matcher === 'Edit|Write|MultiEdit|NotebookEdit').hooks[0].command;
    const server = path.join(home, '.vscode-server', 'bin', 'abc123');
    fs.mkdirSync(server, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(server, 'node'));
    const target = path.join(home, 'proj', 'container.txt');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'before\n');
    const env = { ...process.env, PATH: '/usr/bin:/bin' }; // git and sh, no node
    assert.throws(() => execFileSync('sh', ['-c', 'command -v node'], { env }), 'no node on this PATH');
    const out = execFileSync('sh', ['-c', cmd], { env, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: 'dc', cwd: home, tool_input: { file_path: target } }) }).toString();
    assert.strictEqual(out, '');
    assert.ok(fs.existsSync(require('../lib/store').recordPath(target)), 'the edit was recorded');
    // With no Node.js anywhere it does nothing, and doesn't fail.
    fs.rmSync(path.join(home, '.vscode-server'), { recursive: true });
    execFileSync('sh', ['-c', cmd], { env, input: '{}' });
  });

test('entries from an older version (node … capture.js) are updated in place, not added again', () => {
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const old = `node '${path.join(home, '.agent-change-review', 'hook', 'capture.js')}'`;
  for (const list of Object.values(s.hooks)) for (const e of list) for (const h of e.hooks) if (/agent-change-review/.test(h.command)) h.command = old;
  fs.writeFileSync(settingsFile, JSON.stringify(s));
  const p = claude.plan().plans[0];
  assert.deepStrictEqual([p.entries.length, p.updated], [0, 9], 'nothing new to add: the extension updates it without asking');
  claude.install();
  const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const ours = Object.values(after.hooks).flat().flatMap((e) => e.hooks).filter((h) => /agent-change-review/.test(h.command));
  assert.strictEqual(ours.length, 9);
  assert.ok(ours.every((h) => h.command === claude.plan().command));
  assert.ok(Object.values(after.hooks).flat().flatMap((e) => e.hooks).some((h) => h.command === 'echo mine'), 'other hooks kept');
});

test('a modified hook copy is detected', () => {
  const f = path.join(home, '.agent-change-review', 'hook', 'capture.js');
  fs.appendFileSync(f, '\n// tampered\n');
  assert.strictEqual(claude.status().copy, 'different');
  claude.install();
  assert.strictEqual(claude.status().copy, 'current');
});

test('the installed hook command runs, records an edit, and prints nothing (also for Stop)', { skip: process.platform === 'win32' }, () => {
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  const cmd = s.hooks.PreToolUse.find((e) => e.matcher === 'Edit|Write|MultiEdit|NotebookEdit').hooks[0].command;
  const target = path.join(home, 'proj', 'f.txt');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'before\n');
  const run = (event) => execFileSync('sh', ['-c', cmd], { input: JSON.stringify(event), env: process.env }).toString();
  assert.strictEqual(run({ hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: 's', cwd: home, tool_input: { file_path: target } }), '');
  const rec = JSON.parse(fs.readFileSync(execFileSync('node', ['-e',
    `process.stdout.write(require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'store.js'))}).recordPath(${JSON.stringify(target)}))`]).toString(), 'utf8'));
  assert.strictEqual(rec.text, 'before\n');
  assert.strictEqual(run({ hook_event_name: 'Stop', session_id: 's', last_assistant_message: 'done' }), '');

  // At the next prompt: nothing to tell prints nothing; a decision about this session's change is told once,
  // and only to that session.
  const prompt = (session) => run({ hook_event_name: 'UserPromptSubmit', session_id: session, cwd: path.join(home, 'proj'), prompt: 'next' });
  assert.strictEqual(prompt('s'), '');
  const decisions = require('../lib/decisions');
  decisions.add({ path: target, action: 'undid', sessions: ['s'], hunks: [{ line: 1, theirs: ['after'], now: ['before'] }] });
  assert.strictEqual(prompt('other'), '', 'another session is not told');
  const out = JSON.parse(prompt('s'));
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  const note = out.hookSpecificOutput.additionalContext;
  assert.match(note, /- f\.txt: UNDID your change \(line 1\):/);
  assert.match(note, /    - after\n    \+ before/);
  assert.match(note, /do not make them again/);
  assert.strictEqual(prompt('s'), '', 'told once');
  // Checkpoints: the edit (before any message: a turn of its own) and each message are noted.
  const turns = require('../lib/turns');
  const mine = turns.list().filter((t) => t.session === 's');
  assert.ok(mine.some((t) => t.prompt === 'next'), 'a turn per message');
  const edited = mine.find((t) => Object.keys(t.files).some((p) => p.endsWith('f.txt')));
  assert.strictEqual(turns.blob(edited.files[target].before), 'before\n', 'the file before the edit');
});

test('a home path with quotes and $() is quoted safely', { skip: process.platform === 'win32' }, () => {
  const odd = path.join(home, "it's $(touch PWNED) `x`");
  fs.mkdirSync(odd, { recursive: true });
  claude.install({ home: odd, files: [path.join(odd, 'settings.json')] });
  const s = JSON.parse(fs.readFileSync(path.join(odd, 'settings.json'), 'utf8'));
  const cmd = s.hooks.PreToolUse[0].hooks[0].command;
  execFileSync('sh', ['-c', cmd], { input: '{}', cwd: home });
  assert.ok(!fs.existsSync(path.join(home, 'PWNED')));
  claude.uninstall({ home: odd, files: [path.join(odd, 'settings.json')] });
});

test('Claude Code: uninstall removes only our entries and the hook copy', () => {
  const { removed } = claude.uninstall();
  assert.strictEqual(removed[settingsFile], 9);
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.deepStrictEqual(s.hooks, { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] }] });
  assert.ok(!fs.existsSync(path.join(home, '.agent-change-review', 'hook')));
});

test('Codex: installs hooks only, no AGENTS.md section, no Stop hook; uninstall reverses it', () => {
  fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '# mine\n');
  const r = codex.install();
  assert.strictEqual(r.plans[0].added, 5);
  const h = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));
  assert.deepStrictEqual(Object.keys(h.hooks).sort(), ['PostToolUse', 'PreToolUse', 'UserPromptSubmit']);
  assert.ok(!('matcher' in h.hooks.UserPromptSubmit[0]), 'runs for every prompt');
  assert.deepStrictEqual(codex.plan().plans[0].entries, [], 'set up already: nothing more to add');
  assert.strictEqual(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8'), '# mine\n');
  assert.deepStrictEqual(codex.status(), { installed: true, copy: 'current' });
  // The installed copy loads on its own (no files outside its folder).
  const hook = path.join(home, '.agent-change-review', 'codex', 'hook', 'capture.js');
  const run = (event) => execFileSync('node', [hook], { input: JSON.stringify(event), env: process.env }).toString();
  assert.strictEqual(run({ hook_event_name: 'Stop' }), '');
  // Codex is told about its own changes at the next prompt, once, like Claude.
  const decisions = require('../lib/decisions');
  const target = path.join(home, 'proj', 'g.txt');
  decisions.add({ path: target, action: 'kept', sessions: ['cx'], hunks: [{ line: 3 }] });
  const prompt = () => run({ hook_event_name: 'UserPromptSubmit', session_id: 'cx', cwd: path.join(home, 'proj'), prompt: 'next' });
  const out = JSON.parse(prompt());
  assert.strictEqual(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(out.hookSpecificOutput.additionalContext, /- g\.txt: kept your change \(line 3\)\./);
  assert.strictEqual(prompt(), '', 'told once');
  assert.ok(require('../lib/turns').list().some((t) => t.session === 'cx' && t.source === 'codex' && t.prompt === 'next'), 'Codex turns too');
  const { removed } = codex.uninstall();
  assert.strictEqual(removed[hooksFile], 5);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(hooksFile, 'utf8')).hooks, {});
});

test('uninstall-all deletes the whole data folder', () => {
  claude.install();
  fs.writeFileSync(path.join(home, '.agent-change-review', 'marker'), '');
  execFileSync('node', [path.join(__dirname, '..', 'hook', 'uninstall-all.js')], { env: process.env });
  assert.ok(!fs.existsSync(path.join(home, '.agent-change-review')));
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))).includes('agent-change-review'));
});
