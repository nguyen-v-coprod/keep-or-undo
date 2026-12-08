'use strict';
// The Codex hook. Hardened vs. upstream 0.2.1:
// - Nothing is installed unless the user asks (dialog in the extension, or agentReview.manageCodexHook).
// - No section in Codex's global AGENTS.md and no Stop hook: nothing is added to Codex's instructions, and it
//   is never made to continue a reply.
// - Files live in ~/.agent-change-review/codex, separate from the original extension's ~/.claude-review.
//
// The hook is copied to ~/.agent-change-review/codex/hook and registered in Codex's hooks.json (by default
// ${CODEX_HOME:-~/.codex}/hooks.json) before apply_patch and Bash, after Bash, and when you send a message. Everything else in
// hooks.json is kept, and the old file is saved as hooks.json.bak before it is changed. Codex still asks the
// user to trust new or changed hooks; this never touches config.toml.
const fs = require('fs');
const os = require('os');
const path = require('path');
// The hook, and the means to remove it, which keep working after the extension itself is gone.
const FILES = [['hook/codex/capture.js', 'capture.js'], ['hook/capture.sh', 'capture.sh'], ['lib/store.js', 'store.js'], ['lib/bash.js', 'bash.js'],
  ['lib/patch.js', 'patch.js'], ['lib/decisions.js', 'decisions.js'], ['lib/turns.js', 'turns.js'], ['hook/codex/setup.js', 'setup.js'],
  ['hook/codex/uninstall.js', 'uninstall.js']];

// Same as hook/setup.js (kept here so the installed copy needs no other file).
function quote(value) {
  if (process.platform === 'win32') {
    if (/["%!^&|<>\r\n]/.test(value)) throw new Error('The hook path contains characters unsupported by the Windows command shell.');
    return `"${value}"`;
  }
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
const WANTED = [
  ['PreToolUse', '^apply_patch$', 5],
  ['PostToolUse', '^apply_patch$', 5], // notes the result, so a rewind can find it
  ['PreToolUse', '^Bash$', 30],
  ['PostToolUse', '^Bash$', 30], // Codex also runs PostToolUse after a shell command that fails
  ['UserPromptSubmit', '', 5], // tells Codex which of its changes you kept or undid (no matcher: every prompt)
];
// A command that runs the hook copy, however its path is written.
const OURS = /\.agent-change-review[\\/]+codex[\\/]+hook[\\/]+capture\.(js|sh)/;

// Inside VS Code process.execPath is the editor itself, not Node: run the hook with the Node on PATH there.
// Run by hand with Node, use that Node's absolute path.
const IN_EDITOR = !!process.versions.electron;
function nodeCommand() {
  return IN_EDITOR ? 'node' : quote(process.execPath);
}

function defaultCodexHome(home) {
  return path.resolve(process.env.CODEX_HOME || path.join(home, '.codex'));
}

function paths(home) {
  const root = path.join(home, '.agent-change-review', 'codex');
  return { root, dest: path.join(root, 'hook'), installed: path.join(root, 'installed.json') };
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readBytes(file) {
  try { return fs.readFileSync(file); } catch { return Buffer.alloc(0); }
}

function writeConfig(file, existed, settings) {
  if (existed) fs.copyFileSync(file, `${file}.bak`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function targetsOf(codexHome, targets) {
  return targets && targets.length ? targets.map((f) => path.resolve(f)) : [path.join(codexHome, 'hooks.json')];
}

// Validate each hooks file and work out what install() would change, without writing anything.
// Returns { command, dest, plans: [{ file, settings, existed, entries: [{ event, matcher }], updated }] }.
function plan({ home = os.homedir(), codexHome = defaultCodexHome(home), targets } = {}) {
  const p = paths(home);
  // macOS / Linux: through capture.sh, which finds a Node.js even where none is on the PATH (as hook/setup.js).
  const command = process.platform === 'win32'
    ? `${nodeCommand()} ${quote(path.join(p.dest, 'capture.js'))}` : `sh ${quote(path.join(p.dest, 'capture.sh'))}`;
  const plans = targetsOf(codexHome, targets).map((file) => {
    const existed = fs.existsSync(file);
    const settings = existed ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    if (!settings || Array.isArray(settings) || typeof settings !== 'object') throw new Error(`Expected an object in ${file}`);
    if (settings.hooks === undefined) settings.hooks = {};
    if (!settings.hooks || Array.isArray(settings.hooks) || typeof settings.hooks !== 'object') throw new Error(`Expected a hooks object in ${file}`);
    const entries = [];
    let updated = 0;
    for (const [event, matcher, timeout] of WANTED) {
      if (settings.hooks[event] === undefined) settings.hooks[event] = [];
      const list = settings.hooks[event];
      if (!Array.isArray(list)) throw new Error(`Expected a ${event} array in ${file}`);
      const ours = list
        .flatMap((group) => group && (group.matcher || '') === matcher && Array.isArray(group.hooks) ? group.hooks : [])
        .filter((hook) => hook && hook.type === 'command' && OURS.test(hook.command || ''));
      if (ours.length) {
        for (const hook of ours) {
          let changed = false;
          // By hand, the Node running setup is authoritative. From the editor, keep a working registration.
          if ((process.platform !== 'win32' || !IN_EDITOR) && hook.command !== command) { hook.command = command; changed = true; }
          if (process.platform === 'win32' && hook.commandWindows !== hook.command) { hook.commandWindows = hook.command; changed = true; }
          if (changed) updated++;
        }
        continue;
      }
      const handler = { type: 'command', command, timeout };
      if (process.platform === 'win32') handler.commandWindows = command;
      list.push(matcher ? { matcher, hooks: [handler] } : { hooks: [handler] });
      entries.push({ event, matcher });
    }
    return { file, settings, existed, entries, updated };
  });
  return { command, dest: p.dest, plans };
}

function status({ home = os.homedir(), codexHome = defaultCodexHome(home) } = {}) {
  const p = paths(home);
  const known = readJson(p.installed, {});
  const files = [...new Set([...(known.targets || []), path.join(codexHome, 'hooks.json')])];
  const installed = files.some((file) => {
    const s = readJson(file, null);
    return !!(s && s.hooks && typeof s.hooks === 'object' && Object.values(s.hooks).some((list) => Array.isArray(list)
      && list.some((g) => g && Array.isArray(g.hooks) && g.hooks.some((h) => OURS.test((h && h.command) || '')))));
  });
  let copy = 'current';
  for (const [from, name] of FILES) {
    const out = readBytes(path.join(p.dest, name));
    if (!out.length) { copy = 'missing'; break; }
    if (!out.equals(fs.readFileSync(path.join(__dirname, '..', '..', from)))) copy = 'different';
  }
  return { installed, copy };
}

// Copy the hook and add it to each hooks file that doesn't have it yet. Every hooks file is validated before
// anything is written. Running it again changes nothing.
// Returns { dest, copied, plans: [{ file, added, updated }] }.
function install({ home = os.homedir(), codexHome = defaultCodexHome(home), targets } = {}) {
  const p = paths(home);
  const { plans } = plan({ home, codexHome, targets });
  fs.mkdirSync(p.dest, { recursive: true, mode: 0o700 });
  let copied = false;
  for (const [from, name] of FILES) {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', from));
    const out = path.join(p.dest, name);
    if (!src.equals(readBytes(out))) {
      const tmp = `${out}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, src, { mode: 0o600 });
      fs.renameSync(tmp, out);
      copied = true;
    }
  }
  for (const { file, settings, existed, entries, updated } of plans) {
    if (entries.length || updated) writeConfig(file, existed, settings);
  }
  // Remember where it went, so the uninstall (which has no VS Code settings or environment) finds it.
  const known = readJson(p.installed, {});
  const next = {
    targets: [...new Set([...(known.targets || []), ...plans.map((x) => x.file)])],
    codexHomes: [...new Set([...(known.codexHomes || []), codexHome])],
  };
  if (JSON.stringify(next) !== JSON.stringify({ targets: known.targets, codexHomes: known.codexHomes })) {
    fs.writeFileSync(p.installed, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  }
  return { dest: p.dest, copied, plans: plans.map(({ file, entries, updated }) => ({ file, added: entries.length, updated })) };
}

// Take the hook out of every hooks file it was added to (or `targets`), then delete the hook copy. Only
// commands that run the hook copy are removed; other hooks in the same groups stay.
// Returns { removed: { file: hooks removed } }.
function uninstall({ home = os.homedir(), codexHome, targets } = {}) {
  const p = paths(home);
  const known = readJson(p.installed, {});
  const homes = [...new Set([...(known.codexHomes || []), codexHome || defaultCodexHome(home)])];
  const files = targets && targets.length
    ? targets.map((f) => path.resolve(f))
    : [...new Set([...(known.targets || []), ...homes.map((h) => path.join(h, 'hooks.json'))])];
  const removed = {};
  for (const file of files) {
    const settings = readJson(file, null);
    if (!settings || typeof settings.hooks !== 'object' || !settings.hooks || Array.isArray(settings.hooks)) { removed[file] = 0; continue; }
    let n = 0;
    for (const [event, list] of Object.entries(settings.hooks)) {
      if (!Array.isArray(list)) continue;
      let here = 0;
      const kept = [];
      for (const group of list) {
        const before = (group && Array.isArray(group.hooks) && group.hooks) || [];
        const hooks = before.filter((h) => !OURS.test((h && h.command) || ''));
        here += before.length - hooks.length;
        if (hooks.length === before.length) kept.push(group);
        else if (hooks.length) kept.push({ ...group, hooks });
      }
      if (!here) continue;
      n += here;
      if (kept.length) settings.hooks[event] = kept; else delete settings.hooks[event];
    }
    if (n) writeConfig(file, true, settings);
    removed[file] = n;
  }
  fs.rmSync(p.dest, { recursive: true, force: true });
  fs.rmSync(p.installed, { force: true });
  return { removed };
}

module.exports = { install, uninstall, plan, status, defaultCodexHome };
