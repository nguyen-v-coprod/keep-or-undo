'use strict';
// Files an agent changes through a shell tool: Claude Code's Bash and PowerShell, and Codex's shell (which it
// reports as Bash, PowerShell included). Scripts, sed and generators don't go through Edit / Write /
// apply_patch, so nothing records them before the change. In a git repository the hook does it around the command:
// before it, the text of every file that differs from git (git can't give that back) and the line endings of
// every other file; after it, a record for each file the command changed, holding the file as it was before
// the command.
//
// Git is only read, and never runs code from the repository's configuration (hardening vs. upstream 0.2.1):
// - core.fsmonitor is forced off (a repository's .git/config can point it at any program, which `git status`
//   would run);
// - every filter driver git knows of (filter.<name>.clean / smudge / process) is overridden with an empty
//   command, so neither `git status` (which cleans files whose stat info is stale) nor `cat-file --filters`
//   runs them;
// - submodules are not descended into;
// - files with a filter attribute (Git LFS, git-crypt, ...) are left out of review, since without their filter
//   git can't give back what they looked like on disk.
// Sensitive files (see store.isSensitive) are never copied into a snapshot.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
let store, turns = null;
try { store = require('./store'); } catch { store = require('../lib/store'); }
try { turns = require('./turns'); } catch { try { turns = require('../lib/turns'); } catch { /* no checkpoints */ } }

const MAX_BYTES = 5 * 1024 * 1024; // as for a captured file
const MAX_SNAPSHOT = 50 * 1024 * 1024; // past this the command's changes aren't recorded
const STALE_MS = 60 * 60 * 1000; // a snapshot whose command never reported back
const EOL_SCAN_MS = 3000; // past this, files that match git are read back with checkout's line endings
const EOL_SKIP_MS = 24 * 60 * 60 * 1000; // and the repository isn't scanned again for this long

// Path-keyed maps: a file named `constructor` or `__proto__` is a key like any other.
const own = (map, key) => Object.prototype.hasOwnProperty.call(map, key);

const BASE_ENV = () => {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_EXTERNAL_DIFF;
  delete env.GIT_CONFIG_PARAMETERS; // only our own -c settings
  delete env.GIT_CONFIG_COUNT;
  return env;
};

function rawGit(root, args, timeout) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', root, ...args], {
    env: BASE_ENV(), maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout,
  });
}

// -c settings that empty every filter driver configured for `root` (any scope: system, global, repository,
// includes). Reading configuration runs nothing.
const neutered = new Map();
function filterOverrides(root) {
  if (neutered.has(root)) return neutered.get(root);
  const names = new Set();
  try {
    const out = rawGit(root, ['config', '-z', '--get-regexp', '^filter\\.'], 5000).toString();
    for (const entry of out.split('\0')) {
      const key = entry.split('\n', 1)[0]; // -z: "key\nvalue"
      const m = /^filter\.(.+)\.[^.]+$/i.exec(key);
      if (m) names.add(m[1]);
    }
  } catch { /* none configured (exit 1), or not a repository */ }
  const args = [];
  for (const n of names) {
    for (const k of ['clean', 'smudge', 'process']) args.push('-c', `filter.${n}.${k}=`);
    args.push('-c', `filter.${n}.required=false`);
  }
  neutered.set(root, args);
  return args;
}

function git(root, args, timeout) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...filterOverrides(root), '-C', root, ...args], {
    env: BASE_ENV(), maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout,
  });
}

// The top of the git repository holding `cwd`, written the way `cwd` is (not resolved through links).
function repoRoot(cwd) {
  try { return path.resolve(cwd, rawGit(cwd, ['rev-parse', '--show-cdup']).toString().trim() || '.'); } catch { return null; }
}

// Every repository a command can change files in, the one it starts in first: the repository of its folder,
// of the folders it `cd`s into (an agent's shell often sits in a submodule and runs `cd /project && ...`), of
// the agent's project folder; the repositories those are submodules of; and the top one's submodules (a
// generator run from the top writing into one). Only the first gets the line-ending scan (see lineEndings),
// the others cost one `git status` each.
const MAX_REPOS = 24;
function reposFor(cwd, command) {
  const out = [], seen = new Set();
  const add = (root) => {
    if (!root || out.length >= MAX_REPOS) return false;
    let id = root;
    try { id = fs.realpathSync(root); } catch { /* as written */ }
    if (seen.has(id)) return false;
    seen.add(id); out.push(root);
    return true;
  };
  const starts = [cwd, ...cdTargets(cwd, command)];
  if (typeof process.env.CLAUDE_PROJECT_DIR === 'string' && path.isAbsolute(process.env.CLAUDE_PROJECT_DIR)) starts.push(process.env.CLAUDE_PROJECT_DIR);
  const tops = [];
  for (const dir of starts) {
    let root = repoRoot(dir);
    if (!root) continue;
    add(root);
    for (let i = 0; i < 4; i++) {
      const up = superproject(root);
      if (!up) break;
      add(up); root = up;
    }
    if (!tops.includes(root)) tops.push(root);
  }
  for (const top of tops) for (const sub of submodules(top)) add(sub);
  return out;
}

// The folders a command changes into with `cd` / `pushd` (literal paths, ~ and $HOME only), in order.
function cdTargets(cwd, command) {
  if (Array.isArray(command)) command = command[command.length - 1];
  if (typeof command !== 'string' || typeof cwd !== 'string') return [];
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const re = /(?:^|[;&|(\n{]|\b(?:then|do|else))\s*(?:cd|pushd)\s+(?:"([^"`$]*)"|'([^']*)'|((?:~|\$HOME|\$\{HOME\})?[^\s;&|()<>"'`$]*))/g;
  const out = [];
  let at = cwd, m;
  while ((m = re.exec(command)) && out.length < 8) {
    let t = m[1] ?? m[2] ?? m[3];
    if (!t || t === '-') continue;
    if (home) t = t.replace(/^(?:~|\$HOME|\$\{HOME\})(?=$|[\\/])/, home);
    if (/^~/.test(t)) continue;
    at = path.resolve(at, t);
    out.push(at);
  }
  return out;
}

// The repository `root` is a submodule of, or null.
function superproject(root) {
  try { return rawGit(root, ['rev-parse', '--show-superproject-working-tree'], 5000).toString().trim() || null; } catch { return null; }
}

// The checked-out submodules of `top`, from its .gitmodules (read as a config file: runs nothing).
function submodules(top) {
  let out;
  try { out = rawGit(top, ['config', '-z', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], 5000).toString(); } catch { return []; }
  const subs = [];
  for (const entry of out.split('\0')) {
    const rel = entry.slice(entry.indexOf('\n') + 1);
    if (!rel || entry.indexOf('\n') < 0) continue;
    const abs = path.resolve(top, rel);
    const back = path.relative(top, abs);
    if (!back || back.startsWith('..') || path.isAbsolute(back)) continue; // stays inside the repository
    if (fs.existsSync(path.join(abs, '.git'))) subs.push(abs);
  }
  return subs;
}

// Paths (relative to `root`) that differ from git: modified, added, deleted, renamed, untracked.
function differing(root) {
  const fields = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=all'])
    .toString().split('\0');
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) continue;
    out.push(fields[i].slice(3));
    if (fields[i][0] === 'R' || fields[i][0] === 'C') out.push(fields[++i]); // followed by the old path
  }
  return out;
}

// The paths among `rels` that have a filter attribute (LFS, git-crypt, ...). check-attr runs nothing.
function filtered(root, rels) {
  const out = new Set();
  if (!rels.length) return out;
  try {
    const res = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', root, 'check-attr', '-z', '--stdin', 'filter'], {
      env: BASE_ENV(), input: rels.join('\0') + '\0', maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }).toString().split('\0');
    for (let i = 0; i + 2 < res.length; i += 3) {
      if (res[i + 2] !== 'unspecified' && res[i + 2] !== 'unset') out.add(res[i]);
    }
  } catch {
    return new Set(rels); // can't tell: review none of them rather than risk a wrong original
  }
  return out;
}

// The line endings of each tracked file on disk: { path: 'crlf' | 'lf' | 'mixed' }. Git compares files with
// their line endings normalized, so a file it sees as unchanged can still differ from what a checkout writes:
// Windows checks text out as CRLF, while editors and agents may save LF. Git reads every tracked file for
// this. null when it can't tell in time; a repository that large is then left unscanned for a day, rather
// than making every command wait.
function lineEndings(root, dir) {
  const skip = path.join(path.dirname(dir), 'eol-skip', crypto.createHash('sha256').update(root).digest('hex').slice(0, 32));
  try { if (Date.now() - fs.statSync(skip).mtimeMs < EOL_SKIP_MS) return null; } catch { /* scanned in time before */ }
  let out;
  try { out = git(root, ['ls-files', '--eol', '-z'], EOL_SCAN_MS).toString(); } catch (e) {
    if (e.code === 'ETIMEDOUT' || e.signal) {
      try { store.writeAtomic(skip, ''); } catch { /* scanned again next time */ }
    }
    return null;
  }
  const eols = Object.create(null);
  for (const field of out.split('\0')) {
    const tab = field.indexOf('\t');
    const w = tab >= 0 && /\bw\/(crlf|lf|mixed)\b/.exec(field.slice(0, tab));
    if (w) eols[field.slice(tab + 1)] = w[1];
  }
  return eols;
}

// `text` with every line break written as `eol` ('crlf' or 'lf'); as it is without one.
function withEndings(text, eol) {
  if (eol === 'crlf') return text.replace(/\r?\n/g, '\r\n');
  if (eol === 'lf') return text.replace(/\r\n/g, '\n');
  return text;
}

// The file's text; null when it doesn't exist; false when it can't or mustn't be reviewed (binary, too big,
// sensitive).
function textOf(file) {
  if (store.isSensitive(file)) return false;
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_BYTES) return false;
    const bytes = fs.readFileSync(file);
    return bytes.includes(0) ? false : bytes.toString('utf8');
  } catch {
    return null;
  }
}

function snapshotFile(key, dir) {
  return path.join(path.dirname(dir), 'bash', `${String(key).replace(/[^\w.-]/g, '_')}.json`);
}

// Before a shell command. Returns false when there is nothing to do (not in a git repository, too much).
function before(cwd, key, dir = store.storeDir(), command) {
  const roots = reposFor(cwd, command);
  if (!roots.length) return false;
  const budget = { total: 0 };
  const repos = [];
  for (const [i, root] of roots.entries()) {
    const repo = snapRepo(root, dir, i === 0, budget);
    if (repo) repos.push(repo); else if (i === 0) return false;
  }
  if (!repos.length) return false;
  const out = snapshotFile(key, dir);
  store.mkdirPrivate(path.dirname(out));
  for (const name of fs.readdirSync(path.dirname(out))) { // left by commands that never reported back
    const old = path.join(path.dirname(out), name);
    try { if (Date.now() - fs.statSync(old).mtimeMs > STALE_MS) fs.unlinkSync(old); } catch { /* gone */ }
  }
  store.writeAtomic(out, JSON.stringify({ repos }));
  // A small marker naming the repositories, so the extension knows a command is changing files under them
  // (those changes are the agent's, not a rewind).
  store.writeAtomic(runningFile(key, dir), repos.map((r) => r.root).join('\n'));
  return true;
}

// One repository's part of a snapshot: the text of every file that differs from git (git can't give that
// back), and, with `eol`, the line endings of every other file. null when it is too much or git fails.
function snapRepo(root, dir, eolScan, budget) {
  const files = Object.create(null);
  const keep = (rel) => {
    const text = textOf(path.join(root, rel));
    if (typeof text === 'string' && (budget.total += Buffer.byteLength(text, 'utf8')) > MAX_SNAPSHOT) return false;
    files[rel] = text;
    return true;
  };
  let rels;
  try { rels = differing(root); } catch { return null; }
  for (const rel of rels) if (!keep(rel)) return null;
  // Every other file is read back from git after the command, as checkout writes it, then given the line
  // endings it had. Only a file with mixed line endings can't be rebuilt that way, so its text is kept. The
  // endings are stored as the usual ones plus the exceptions, so a snapshot stays small.
  let eol = null;
  const eols = eolScan ? lineEndings(root, dir) : null;
  if (eols) {
    const count = { crlf: 0, lf: 0 };
    for (const [rel, kind] of Object.entries(eols)) {
      if (own(files, rel)) continue;
      if (kind === 'mixed') { if (!keep(rel)) return null; } else count[kind]++;
    }
    eol = { usual: count.crlf > count.lf ? 'crlf' : 'lf', except: Object.create(null) };
    for (const [rel, kind] of Object.entries(eols)) if (!own(files, rel) && kind !== eol.usual) eol.except[rel] = kind;
  }
  return { root, files, eol };
}

function runningFile(key, dir) {
  return snapshotFile(key, dir).replace(/\.json$/, '.running');
}

// Repositories with a shell command in progress (marker younger than `maxAgeMs`).
function running(dir = store.storeDir(), maxAgeMs = 10 * 60 * 1000) {
  const d = path.join(path.dirname(dir), 'bash');
  const roots = [];
  let names = [];
  try { names = fs.readdirSync(d).filter((n) => n.endsWith('.running')); } catch { return roots; }
  for (const n of names) {
    try {
      const f = path.join(d, n);
      if (Date.now() - fs.statSync(f).mtimeMs < maxAgeMs) roots.push(...fs.readFileSync(f, 'utf8').split('\n').filter(Boolean));
    } catch { /* gone */ }
  }
  return roots;
}

// After it: a record for each file the command changed, unless the file's review is already open (its
// record holds the text before the agent's first change). Returns every file the command changed.
function after(key, session = null, dir = store.storeDir(), source = 'claude') {
  const file = snapshotFile(key, dir);
  let snap;
  try { snap = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { try { fs.unlinkSync(runningFile(key, dir)); } catch { /* gone */ } return []; }
  try { fs.unlinkSync(file); } catch { /* gone */ }
  const changed = compare(snap, session, dir, source);
  try { fs.unlinkSync(runningFile(key, dir)); } catch { /* gone */ }
  return changed;
}

// A command started in the background (Claude Code's run_in_background) reports back as soon as it starts,
// and changes files afterwards. Its snapshot stays open: it is compared at once, then again at every later
// hook event of its session (settle), each time moving forward to the files as they are then, so what the
// user kept or changed between two looks is never taken for the command's. Watched for BACKGROUND_MS.
const BACKGROUND_MS = STALE_MS;

function keepOpen(key, session = null, dir = store.storeDir(), source = 'claude') {
  const file = snapshotFile(key, dir);
  let snap;
  try { snap = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; }
  snap.background = { session, source, since: Date.now() };
  return look(file, key, snap, dir);
}

// Every open background command of `session`: record what it changed since the last look.
function settle(session, dir = store.storeDir()) {
  if (typeof session !== 'string' || !session) return [];
  const d = path.join(path.dirname(dir), 'bash');
  let names = [];
  try { names = fs.readdirSync(d).filter((n) => n.endsWith('.json')); } catch { return []; }
  const changed = [];
  for (const n of names) {
    const file = path.join(d, n);
    let snap;
    try { snap = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (!snap || !snap.background || snap.background.session !== session) continue;
    changed.push(...look(file, n.replace(/\.json$/, ''), snap, dir));
  }
  return changed;
}

function look(file, key, snap, dir) {
  const { session, source, since } = snap.background;
  const changed = compare(snap, session, dir, source || 'claude', true);
  if (!(Date.now() - since < BACKGROUND_MS)) {
    for (const f of [file, runningFile(key, dir)]) try { fs.unlinkSync(f); } catch { /* gone */ }
  } else {
    store.writeAtomic(file, JSON.stringify(snap));
    const roots = (Array.isArray(snap.repos) ? snap.repos : [snap]).map((r) => r.root).filter((r) => typeof r === 'string');
    store.writeAtomic(runningFile(key, dir), roots.join('\n')); // still changing files there
  }
  return changed;
}

// Records each file changed since `snap`; with `roll`, moves `snap` forward to the files as they are now.
function compare(snap, session, dir, source, roll = false) {
  const repos = snap && Array.isArray(snap.repos) ? snap.repos : [snap]; // [snap]: one written by 0.4.4 or older
  return repos.flatMap((repo) => compareRepo(repo, session, dir, source, roll));
}

function compareRepo(repo, session, dir, source, roll) {
  const { root, files, eol } = repo || {};
  if (typeof root !== 'string' || !files || typeof files !== 'object') return [];
  let rels;
  try { rels = differing(root); } catch { return []; }
  const candidates = [...new Set([...Object.keys(files), ...rels])];
  const fromGit = candidates.filter((rel) => !own(files, rel));
  const skip = filtered(root, fromGit);
  const changed = [];
  for (const rel of candidates) {
    let was;
    if (own(files, rel)) was = files[rel];
    else if (skip.has(rel)) continue;
    else { // matched git before the command
      try {
        // As checkout writes it (core.autocrlf, .gitattributes eol / encoding; no filter drivers), with the
        // line endings it had on disk.
        const bytes = git(root, ['cat-file', '--filters', `:${rel}`]);
        was = bytes.length > MAX_BYTES || bytes.includes(0) ? false
          : withEndings(bytes.toString('utf8'), eol && (own(eol.except, rel) ? eol.except[rel] : eol.usual));
      } catch {
        was = null; // not in git: the command created it
      }
    }
    const abs = path.join(root, rel);
    const now = textOf(abs);
    // Checkpoints: a file the command created can be deleted again, even one that can't be reviewed.
    if (turns && was === null && now === false) checkpoint(session, source, abs, null, undefined);
    // (defineProperty: a file named __proto__ is a key like any other)
    if (roll && now !== was) Object.defineProperty(files, rel, { value: now, enumerable: true, writable: true, configurable: true });
    if (was === false || now === false || now === was) continue;
    changed.push(abs);
    store.captureText(abs, was, session, dir, source);
    try { store.remember(abs, now, dir); } catch { /* only rewinds depend on it */ }
    checkpoint(session, source, abs, was, now);
  }
  return changed;
}

// The file before and after the command, for checkpoints (turns.js). Never gets in the hook's way.
function checkpoint(session, source, abs, was, now) {
  if (!turns) return;
  try {
    turns.noteBefore(session, source, abs, was, 'shell');
    if (now !== undefined) turns.noteAfter(session, abs, now);
  } catch { /* the review doesn't depend on it */ }
}

module.exports = { before, after, keepOpen, settle, running, _test: { git, filterOverrides, filtered, differing, reposFor, cdTargets } };
