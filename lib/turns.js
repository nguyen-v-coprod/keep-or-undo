'use strict';
// Checkpoints (fork addition): what every file an agent changed looked like before each of your messages, so
// the files can be put back exactly as they were at that moment, like Cursor's "Restore checkpoint", shell
// commands included.
//
// The hooks write it. When you send a message (UserPromptSubmit) a turn starts for that session. Before the
// agent first changes a file in that turn (an edit tool, apply_patch, or a shell command in a git
// repository), the file's content is saved; null means it didn't exist yet, so a restore deletes it. After
// the change the new content's hash is noted too, so a restore can tell when someone changed the file since.
//
// One file per session (turns/s-<hash>.json, written under a lock: an agent can run tools in parallel), and
// the contents once each in turns/blobs/<hash> (identical contents are stored once). Private (0700 / 0600)
// like the baselines; sensitive, binary and very large files are never saved. Turns are kept 14 days, at
// most 100 per session. The extension writes the "off" marker when agentReview.checkpoints is off.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let store;
try { store = require('./store'); } catch { store = require('../lib/store'); }

const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_TURNS = 100;
const MAX_PROMPT = 160;

function dir() {
  return process.env.CHANGE_REVIEW_TURNS_DIR || path.join(path.dirname(store.storeDir()), 'turns');
}
const blobDir = (d) => path.join(d, 'blobs');
const sessionFile = (session, d) =>
  path.join(d, `s-${crypto.createHash('sha256').update(String(session || 'none')).digest('hex').slice(0, 32)}.json`);

function enabled(d = dir()) { return !fs.existsSync(path.join(d, 'off')); }
function setEnabled(on, d = dir()) {
  const f = path.join(d, 'off');
  if (on) { try { fs.unlinkSync(f); } catch { /* already on */ } } else store.writeAtomic(f, '');
}

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 40);
// The content's hash, as `after` notes it (null: missing).
const stateHash = (text) => (text === null ? null : hash(text));

function putBlob(text, d) {
  const h = hash(text);
  const f = path.join(blobDir(d), h);
  if (!fs.existsSync(f)) store.writeAtomic(f, text);
  return h;
}

// The saved content, or undefined when it is gone.
function blob(h, d = dir()) {
  if (typeof h !== 'string' || !/^[0-9a-f]{40}$/.test(h)) return undefined;
  try { return fs.readFileSync(path.join(blobDir(d), h), 'utf8'); } catch { return undefined; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Run `fn` holding the session file's lock (hook processes for parallel tool calls run at the same time).
function locked(file, fn) {
  store.mkdirPrivate(path.dirname(file));
  const lock = file + '.lock';
  let fd;
  for (let i = 0; ; i++) {
    try { fd = fs.openSync(lock, 'wx', 0o600); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.unlinkSync(lock); } catch { /* released */ }
      if (i >= 200) return undefined;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try { return fn(); } finally { fs.closeSync(fd); try { fs.unlinkSync(lock); } catch { /* gone */ } }
}

function load(file, session, source) {
  const j = readJson(file);
  const list = j && Array.isArray(j.turns) ? j.turns.filter((t) => t && typeof t.id === 'string' && t.files && typeof t.files === 'object') : [];
  return { session: j && typeof j.session === 'string' ? j.session : session, source: (j && j.source) || source, turns: list };
}

function save(file, data) {
  const now = Date.now();
  data.turns = data.turns.filter((t) => now - t.at < KEEP_MS).slice(-MAX_TURNS);
  store.writeAtomic(file, JSON.stringify(data));
}

// The first words of the message, on one line, without the context blocks editors add (<ide_opened_file>…).
function tidy(prompt) {
  if (typeof prompt !== 'string') return '';
  const s = prompt.replace(/<([a-z_-]+)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > MAX_PROMPT ? s.slice(0, MAX_PROMPT - 1) + '…' : s;
}

// A message was sent: a new turn for this session.
function start(session, source, cwd, prompt, d = dir()) {
  if (!session || !enabled(d)) return null;
  const file = sessionFile(session, d);
  return locked(file, () => {
    const data = load(file, session, source);
    const t = { id: crypto.randomBytes(8).toString('hex'), at: Date.now(), prompt: tidy(prompt), cwd: typeof cwd === 'string' ? cwd : '', files: {} };
    data.turns.push(t);
    save(file, data);
    return t.id;
  });
}

// The file as it is just before the agent changes it (`text`: its content, or null when it doesn't exist).
// Only the first state in a turn counts: that is what the file was when the turn began.
function noteBefore(session, source, filePath, text, via, d = dir()) {
  if (!session || typeof filePath !== 'string' || !(typeof text === 'string' || text === null) || !enabled(d)) return false;
  const abs = store.normalize(filePath);
  if (store.isSensitive(abs) || (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > store.MAX_BYTES)) return false;
  const file = sessionFile(session, d);
  return !!locked(file, () => {
    const data = load(file, session, source);
    let t = data.turns[data.turns.length - 1];
    // No message seen yet (hook set up mid-session): a turn without a message.
    if (!t) { t = { id: crypto.randomBytes(8).toString('hex'), at: Date.now(), prompt: '', cwd: '', files: {} }; data.turns.push(t); }
    if (Object.prototype.hasOwnProperty.call(t.files, abs)) return false;
    t.files[abs] = { before: text === null ? null : putBlob(text, d), via: via === 'shell' ? 'shell' : 'edit', first: Date.now() };
    save(file, data);
    return true;
  });
}

// The file as the agent left it (null: deleted), for telling later changes by someone else apart, and for
// showing what one message changed. `after` is the content's hash, which is also its blob's name: the content
// is saved too, so the checkpoint list can show the message's diff.
function noteAfter(session, filePath, text, d = dir()) {
  if (!session || typeof filePath !== 'string' || !(typeof text === 'string' || text === null) || !enabled(d)) return false;
  const abs = store.normalize(filePath);
  const file = sessionFile(session, d);
  if (!fs.existsSync(file)) return false;
  return !!locked(file, () => {
    const data = load(file, session);
    const t = data.turns[data.turns.length - 1];
    if (!t || !Object.prototype.hasOwnProperty.call(t.files, abs)) return false;
    if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') <= store.MAX_BYTES) putBlob(text, d);
    t.files[abs].after = stateHash(text);
    save(file, data);
    return true;
  });
}

// Every turn of every session, oldest first: { id, at, prompt, cwd, files, session, source }.
function list(d = dir()) {
  let names = [];
  try { names = fs.readdirSync(d).filter((n) => /^s-[0-9a-f]{32}\.json$/.test(n)); } catch { return []; }
  const out = [];
  for (const n of names) {
    const j = load(path.join(d, n));
    if (typeof j.session !== 'string') continue;
    for (const t of j.turns) if (Number.isFinite(t.at)) out.push({ ...t, session: j.session, source: j.source === 'codex' ? 'codex' : 'claude' });
  }
  return out.sort((a, b) => a.at - b.at);
}

// What putting `session`'s files back to how they were at `time` changes: every file one of its turns since
// then changed, with its content from the first of those turns. [{ path, before (text or null), after (the
// last state the agent left, a hash or undefined), turns }], plus the turns it goes back over.
function plan(session, time, all = list(), d = dir()) {
  const since = all.filter((t) => t.session === session && t.at >= time);
  const byPath = new Map();
  for (const t of since) {
    for (const [p, f] of Object.entries(t.files)) {
      if (!f || (f.before !== null && typeof f.before !== 'string')) continue;
      const cur = byPath.get(p);
      if (!cur) {
        const before = f.before === null ? null : blob(f.before, d);
        if (before === undefined) continue; // its saved content is gone
        byPath.set(p, { path: p, before, after: f.after, via: f.via });
      } else if (f.after !== undefined) cur.after = f.after;
      if (cur && f.via === 'shell') cur.via = 'shell';
    }
  }
  return { turns: since, files: [...byPath.values()] };
}

// A file's text for a checkpoint: null when missing, undefined when it can't be saved (binary, too large,
// sensitive, unreadable).
function fileText(filePath) {
  const abs = store.normalize(filePath);
  if (store.isSensitive(abs)) return undefined;
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > store.MAX_BYTES) return undefined;
    const bytes = fs.readFileSync(abs);
    return bytes.includes(0) ? undefined : bytes.toString('utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? null : undefined;
  }
}

// Drop old turns and the contents no turn uses any more.
function prune(d = dir()) {
  let names = [];
  try { names = fs.readdirSync(d).filter((n) => /^s-[0-9a-f]{32}\.json$/.test(n)); } catch { return; }
  const used = new Set();
  const now = Date.now();
  for (const n of names) {
    const file = path.join(d, n);
    locked(file, () => {
      const data = load(file);
      const kept = data.turns.filter((t) => now - t.at < KEEP_MS);
      if (!kept.length) { try { fs.unlinkSync(file); } catch { /* gone */ } return; }
      if (kept.length !== data.turns.length) save(file, { ...data, turns: kept });
      for (const t of kept) {
        for (const f of Object.values(t.files)) {
          if (f && typeof f.before === 'string') used.add(f.before);
          if (f && typeof f.after === 'string') used.add(f.after);
        }
      }
    });
  }
  let blobs = [];
  try { blobs = fs.readdirSync(blobDir(d)); } catch { return; }
  for (const b of blobs) {
    const f = path.join(blobDir(d), b);
    // A blob written moments ago may belong to a turn being saved right now.
    try { if (!used.has(b) && now - fs.statSync(f).mtimeMs > 60000) fs.unlinkSync(f); } catch { /* gone */ }
  }
}

// What one turn did to one file: { before, after } as texts, null for a file that didn't exist (before) or
// was deleted (after), undefined when that side's content is not saved (a turn noted by an older hook, a
// file too large). The after side of an older turn is often still there: the same content saved as the
// next turn's "before", or the file as it is now (`current`, its text or null) when it hasn't changed since.
function turnFile(turn, filePath, current, d = dir()) {
  const f = turn && turn.files && Object.prototype.hasOwnProperty.call(turn.files, filePath) ? turn.files[filePath] : null;
  if (!f) return null;
  const before = f.before === null ? null : blob(f.before, d);
  let after;
  if (f.after === null) after = null;
  else if (typeof f.after === 'string') {
    after = blob(f.after, d);
    if (after === undefined && typeof current === 'string' && stateHash(current) === f.after) after = current;
  }
  return { before, after };
}

module.exports = { dir, enabled, setEnabled, start, noteBefore, noteAfter, list, plan, blob, prune, tidy, stateHash, fileText, turnFile };
