'use strict';
// The Claude Code hook. Hardened vs. upstream 0.2.1:
// - Nothing is installed unless the user asks: the extension calls install() only after the user confirms
//   in a dialog that lists exactly what will change (or with agentReview.manageHook turned on).
// - No user-level rule (rules/*.md) and no Stop hook. The only thing added to Claude's context is, at your next
//   message, which of its changes you kept or undid (UserPromptSubmit; off with agentReview.tellAgent).
// - The hook command quotes its path for the shell (single quotes on macOS / Linux).
// - Files live in ~/.agent-change-review, separate from the original extension's ~/.claude-review.
//
// The hook is copied to ~/.agent-change-review/hook and runs from Claude Code's settings (by default
// ~/.claude/settings.json) before and after Edit / Write / MultiEdit / NotebookEdit / Bash / PowerShell. Everything else in a settings file is kept, and the old file is saved as
// settings.json.bak before it is changed.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// The hook, and the means to remove it, which keep working after the extension itself is gone.
const FILES = [['hook/capture.js', 'capture.js'], ['hook/capture.sh', 'capture.sh'], ['lib/store.js', 'store.js'], ['lib/bash.js', 'bash.js'],
  ['lib/decisions.js', 'decisions.js'], ['lib/turns.js', 'turns.js'], ['hook/setup.js', 'setup.js'], ['hook/uninstall.js', 'uninstall.js']];
const WANTED = [
  ['PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit', 5],
  ['PostToolUse', 'Edit|Write|MultiEdit|NotebookEdit', 5], // notes the result, so a rewind can find it
  ['PreToolUse', 'Bash', 10],
  ['PostToolUse', 'Bash', 10],
  ['PostToolUseFailure', 'Bash', 10], // a command that fails can still have changed files
  // Claude Code's PowerShell tool (Windows), recorded like Bash. More time: on Windows without Git Bash,
  // PowerShell is Claude's only shell, and there a PreToolUse hook that times out blocks the command.
  ['PreToolUse', 'PowerShell', 30],
  ['PostToolUse', 'PowerShell', 30],
  ['PostToolUseFailure', 'PowerShell', 30],
  // At your next message: which of Claude's changes you kept or undid (agentReview.tellAgent).
  ['UserPromptSubmit', '', 5],
];
// A command that runs the hook copy, however its path is written ($HOME/…, C:\…, C:/…).
const OURS = /\.agent-change-review[\\/]+hook[\\/]+capture\.(js|sh)/;

function quote(value) {
  if (process.platform === 'win32') {
    if (/["%!^&|<>\r\n]/.test(value)) throw new Error('The hook path contains characters unsupported by the Windows command shell.');
    return `"${value}"`;
  }
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function paths(home) {
  const root = path.join(home, '.agent-change-review');
  return { root, dest: path.join(root, 'hook'), installed: path.join(root, 'installed.json') };
}

// Claude Code's user settings: in CLAUDE_CONFIG_DIR when that is set.
function defaultSettings(home) {
  return path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readBytes(file) {
  try { return fs.readFileSync(file); } catch { return Buffer.alloc(0); }
}

function writeSettings(file, settings) {
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

// macOS / Linux: through capture.sh, which finds a Node.js even where none is on the PATH (dev containers,
// SSH, WSL: VS Code's own server ships one). Windows: Node.js on the PATH.
function commandFor(home) {
  const dest = paths(home).dest;
  return process.platform === 'win32' ? `node ${quote(path.join(dest, 'capture.js'))}` : `sh ${quote(path.join(dest, 'capture.sh'))}`;
}

function targetsOf(home, files) {
  return files && files.length ? files.map((f) => path.resolve(f)) : [defaultSettings(home)];
}

// What install() would change in each settings file, without writing anything:
// { command, dest, plans: [{ file, entries: [{ event, matcher }] (to add), updated (entries of ours whose
// command changes, e.g. from an older version) }] }. Throws if a settings file isn't JSON.
function plan({ home = os.homedir(), files } = {}) {
  const command = commandFor(home);
  const plans = targetsOf(home, files).map((file) => {
    const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    const hooks = (settings && settings.hooks) || {};
    const entries = [];
    let updated = 0;
    for (const [event, matcher] of WANTED) {
      const ours = (Array.isArray(hooks[event]) ? hooks[event] : [])
        .filter((e) => e && (e.matcher || '') === matcher)
        .flatMap((e) => (Array.isArray(e.hooks) ? e.hooks : []))
        .filter((h) => h && OURS.test(h.command || ''));
      if (ours.some((h) => h.command === command)) continue;
      if (ours.length) updated++; else entries.push({ event, matcher });
    }
    return { file, entries, updated };
  });
  return { command, dest: paths(home).dest, plans };
}

// The installed hook copy, compared with the files this version ships:
// { installed (a settings file runs it), copy: 'missing' | 'current' | 'different' }.
function status({ home = os.homedir(), files } = {}) {
  const p = paths(home);
  const known = readJson(p.installed, []);
  const targets = [...new Set([...known, ...targetsOf(home, files)])];
  const installed = targets.some((file) => {
    const s = readJson(file, null);
    return !!(s && s.hooks && typeof s.hooks === 'object'
      && Object.values(s.hooks).some((list) => Array.isArray(list)
        && list.some((e) => ((e && e.hooks) || []).some((h) => OURS.test((h && h.command) || '')))));
  });
  let copy = 'current';
  for (const [from, name] of FILES) {
    const out = readBytes(path.join(p.dest, name));
    if (!out.length) { copy = 'missing'; break; }
    if (!out.equals(fs.readFileSync(path.join(__dirname, '..', from)))) copy = 'different';
  }
  return { installed, copy };
}

// SHA-256 of each shipped hook file, for the README / a manual check of the copy.
function digests() {
  return Object.fromEntries(FILES.map(([from, name]) =>
    [name, crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', from))).digest('hex')]));
}

// Copy the hook and add it to each settings file that doesn't have it yet. Running it again changes nothing.
// Returns { dest, copied (the copy was new or out of date), added: { file: entries added } }.
function install({ home = os.homedir(), files } = {}) {
  const p = paths(home);
  const { command, plans } = plan({ home, files }); // throws, changing nothing, if a file isn't JSON
  fs.mkdirSync(p.root, { recursive: true, mode: 0o700 });
  fs.mkdirSync(p.dest, { recursive: true, mode: 0o700 });
  let copied = false;
  for (const [from, name] of FILES) {
    const src = fs.readFileSync(path.join(__dirname, '..', from));
    const out = path.join(p.dest, name);
    if (!src.equals(readBytes(out))) {
      const tmp = `${out}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, src, { mode: 0o600 });
      fs.renameSync(tmp, out);
      copied = true;
    }
  }
  const added = {};
  for (const { file, entries, updated } of plans) {
    if (entries.length || updated) {
      const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      settings.hooks = settings.hooks || {};
      // Our own entries from an older version run the new command (nothing else in them changes).
      for (const list of Object.values(settings.hooks)) {
        if (!Array.isArray(list)) continue;
        for (const e of list) for (const h of (e && Array.isArray(e.hooks) ? e.hooks : [])) {
          if (h && OURS.test(h.command || '') && h.command !== command) h.command = command;
        }
      }
      for (const { event, matcher } of entries) {
        const [, , timeout] = WANTED.find(([e, m]) => e === event && m === matcher);
        const hooks = [{ type: 'command', command, timeout }];
        (settings.hooks[event] = settings.hooks[event] || []).push(matcher ? { matcher, hooks } : { hooks });
      }
      writeSettings(file, settings);
    }
    added[file] = entries.length;
  }
  // Remember where it went, so the uninstall (which has no VS Code settings or environment) finds it.
  const known = readJson(p.installed, []);
  const all = [...new Set([...known, ...plans.map((x) => x.file)])];
  if (all.length !== known.length) fs.writeFileSync(p.installed, JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
  return { dest: p.dest, copied, added };
}

// Take the hook out of every settings file it was added to (or `files`), then delete the hook copy. Only
// commands that run the hook copy are removed; other hooks in the same entries stay.
// Returns { removed: { file: hooks removed } }.
function uninstall({ home = os.homedir(), files } = {}) {
  const p = paths(home);
  const targets = files && files.length
    ? files.map((f) => path.resolve(f))
    : [...new Set([...readJson(p.installed, []), defaultSettings(home)])];
  const removed = {};
  for (const file of targets) {
    const settings = readJson(file, null);
    if (!settings || typeof settings.hooks !== 'object' || !settings.hooks) { removed[file] = 0; continue; } // missing, not JSON, or no hooks: left as it is
    let n = 0;
    for (const [event, list] of Object.entries(settings.hooks)) {
      if (!Array.isArray(list)) continue;
      let here = 0;
      const kept = [];
      for (const entry of list) {
        const before = (entry && entry.hooks) || [];
        const hooks = before.filter((h) => !OURS.test((h && h.command) || ''));
        here += before.length - hooks.length;
        if (hooks.length === before.length) kept.push(entry);
        else if (hooks.length) kept.push({ ...entry, hooks });
      }
      if (!here) continue;
      n += here;
      if (kept.length) settings.hooks[event] = kept; else delete settings.hooks[event];
    }
    if (n && !Object.keys(settings.hooks).length) delete settings.hooks;
    if (n) writeSettings(file, settings);
    removed[file] = n;
  }
  fs.rmSync(p.dest, { recursive: true, force: true });
  fs.rmSync(p.installed, { force: true });
  return { removed };
}

module.exports = { install, uninstall, plan, status, digests, defaultSettings, quote };
