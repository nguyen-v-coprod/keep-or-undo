'use strict';
// Baselines: each file as it was before the agent's first edit, one JSON record per file:
// { path, existed, text, capturedAt, session, resolved }. A missing file is recorded with existed: false.
// A record is never deleted when its file matches it: the hook writes it a moment before the agent's edit
// lands, and an undo can bring changes back. Once every change is accepted or rejected it is marked
// resolved, and the hook replaces a resolved record with the file as it is before the agent's next edit.
//
// Hardening (vs. upstream Change-by-Change Review 0.2.1):
// - Everything lives in ~/.agent-change-review, not ~/.claude-review, so this fork and the original never
//   share hook copies or records.
// - Directories are created 0700 and files 0600: the records hold full file contents.
// - Files that usually hold secrets (.env, keys, credentials, ~/.ssh, ...) are never recorded.
// - Records whose file name doesn't match the hash of their own `path` are ignored, so a planted record
//   can't point Reject at an arbitrary file.
// - Unresolved records are dropped too after a while (30 days), not kept forever.
//
// Fork addition, rewind support: each record keeps a short history of (file content hash, review state)
// pairs, so a file that goes back to an earlier content (Claude Code's rewind, a checkpoint restore) can get
// its review back to how it was at that time. See remember() / recall().
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 5 * 1024 * 1024;
const HISTORY_MAX = 60; // states kept per file
const HISTORY_TEXT_BYTES = 8 * 1024 * 1024; // baselines kept for them, per file
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

// File names / path segments that usually hold secrets. Such files are never copied into the store, so the
// agent's edits to them can't be reviewed here (review them with git instead).
const SENSITIVE_NAMES = [
  /^\.env(\..*)?$/i, // .env, .env.local, .env.production, ...
  /\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|tfvars)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/i,
  /^\.?(npmrc|pypirc|netrc|pgpass|git-credentials|htpasswd)$/i,
  /^_netrc$/i,
  /^credentials(\.json|\.ya?ml)?$/i,
  /^secrets?\.(json|ya?ml|toml|env|ini)$/i,
  /^service[-_]?account.*\.json$/i,
  /^terraform\.tfstate(\.backup)?$/i,
];
const SENSITIVE_DIRS = /(^|[\\/])\.(ssh|aws|gnupg|kube|docker|azure|gcloud)([\\/]|$)/i;

function isSensitive(filePath) {
  const name = path.basename(filePath);
  return SENSITIVE_DIRS.test(path.dirname(filePath)) || SENSITIVE_NAMES.some((re) => re.test(name));
}

function dataRoot() {
  return path.join(os.homedir(), '.agent-change-review');
}

function storeDir() {
  return process.env.CHANGE_REVIEW_DIR || path.join(dataRoot(), 'baselines');
}

// Create `dir` (and missing parents) private to the user, and tighten `dir` itself if it already existed
// with a wider mode (a store created by an older version, or by hand).
function mkdirPrivate(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  if (process.platform === 'win32') return;
  try {
    const st = fs.statSync(dir);
    if ((st.mode & 0o077) !== 0 && st.uid === process.getuid()) fs.chmodSync(dir, DIR_MODE);
  } catch { /* gone, or not ours */ }
}

// The absolute path, as VS Code's Uri.fsPath writes it: on Windows that has a lower-case drive letter,
// while the agents pass paths as typed (C:\…), and both must find the same record.
function normalize(filePath, platform = process.platform) {
  if (platform !== 'win32') return path.posix.resolve(filePath);
  return path.win32.resolve(filePath).replace(/^[A-Z]:/, (d) => d.toLowerCase());
}

function recordId(filePath) {
  return crypto.createHash('sha256').update(normalize(filePath)).digest('hex').slice(0, 32);
}

function recordPath(filePath, dir = storeDir()) {
  return path.join(dir, recordId(filePath) + '.json');
}

// Write `text` to `file` through a fresh 0600 temp file and a rename, so the file is never half-written and
// never readable by others, whatever mode an older copy had.
function writeAtomic(file, text) {
  mkdirPrivate(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, { mode: FILE_MODE, flag: 'wx' });
  // On Windows, replacing a file that another process is reading (the extension, an antivirus scan)
  // fails for a moment with EPERM / EACCES / EBUSY: try again for up to a second.
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (i >= 100 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        try { fs.unlinkSync(tmp); } catch { /* gone */ }
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

// Record `filePath` as it is now, unless a baseline with changes still to review exists (the first edit
// keeps the original). Returns true when a record was written. Binary, very large or sensitive files are
// skipped.
function capture(filePath, session = null, dir = storeDir(), source = 'claude') {
  const abs = normalize(filePath);
  if (isSensitive(abs)) return false;
  let text = null;
  if (fs.existsSync(abs)) {
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > MAX_BYTES) return false;
    const bytes = fs.readFileSync(abs);
    if (bytes.includes(0)) return false;
    text = bytes.toString('utf8');
  }
  return captureText(abs, text, session, dir, source);
}

// Every agent session whose edits are in the record's pending changes (`session` is only the first one).
function sessionsOf(rec) {
  const list = Array.isArray(rec && rec.sessions) ? rec.sessions.filter((s) => typeof s === 'string') : [];
  if (rec && typeof rec.session === 'string' && !list.includes(rec.session)) list.unshift(rec.session);
  return list;
}

function withSession(list, session) {
  return typeof session === 'string' && session && !list.includes(session) ? [...list, session].slice(-20) : list;
}

// Both adapters use one original per file. Serialize captures so simultaneous hook processes cannot
// replace an unresolved original with a later version of the file. Shell snapshots use this too.
function captureText(filePath, text, session = null, dir = storeDir(), source = 'claude') {
  const abs = normalize(filePath), out = recordPath(abs, dir), lock = out + '.lock';
  if (isSensitive(abs)) return false;
  mkdirPrivate(dir);
  let fd;
  for (let i = 0; ; i++) {
    try { fd = fs.openSync(lock, 'wx', FILE_MODE); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.unlinkSync(lock); } catch { /* released */ }
      if (i >= 100) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const existing = read(abs, dir);
    const agentAt = Date.now(); // an agent is about to change (or just changed) this file: not a rewind
    if (existing && !existing.resolved) {
      const sources = existing.sources || ['claude'];
      write({ ...existing, sources: sources.includes(source) ? sources : [...sources, source],
        sessions: withSession(sessionsOf(existing), session), agentAt }, dir);
      return false;
    }
    write({ path: abs, existed: text !== null, text: text ?? '', capturedAt: new Date().toISOString(),
      session, sessions: withSession([], session), sources: [source], resolved: false, agentAt }, dir); // history carried over by write()
    return true;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

// A record is only trusted when it is well-formed and stored under the hash of its own path.
function valid(rec, fileName) {
  return !!rec && typeof rec === 'object' && typeof rec.path === 'string' && typeof rec.text === 'string'
    && path.isAbsolute(rec.path) && fileName === recordId(rec.path) + '.json';
}

function read(filePath, dir = storeDir()) {
  try {
    const file = recordPath(filePath, dir);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    return valid(rec, path.basename(file)) && normalize(rec.path) === normalize(filePath) ? rec : null;
  } catch {
    return null;
  }
}

// History and its baselines are owned by remember(): any other write keeps the ones on disk (callers hold
// copies of older records, e.g. for undo).
function write(rec, dir = storeDir(), { history } = {}) {
  let next = rec;
  if (history) next = { ...rec, history: history.history, texts: history.texts };
  else {
    const cur = read(rec.path, dir);
    const { history: _h, texts: _t, ...rest } = rec;
    next = cur && cur.history ? { ...rest, history: cur.history, texts: cur.texts } : rest;
  }
  writeAtomic(recordPath(rec.path, dir), JSON.stringify(next));
}

// ---------- history, for rewinds ----------
// rec.history: [{ at, file, base, existed, resolved, capturedAt, capture? }], oldest first. `file` is the hash of the
// file's content then ('missing' when it didn't exist), `base` the hash of the baseline then, whose text is in
// rec.texts[base]. Consecutive identical states are stored once.

function hashText(text) {
  return text === null || text === undefined ? 'missing' : crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
}

const SAME = ['file', 'base', 'existed', 'resolved', 'capturedAt'];
const sameState = (a, b) => !!a && !!b && SAME.every((k) => a[k] === b[k]);

function stateOf(rec, fileText) {
  return { file: hashText(fileText), base: hashText(rec.text), existed: !!rec.existed, resolved: !!rec.resolved, capturedAt: rec.capturedAt };
}

// Note the file's content now (`fileText`, null when missing) with the record's state. A record captured
// since the last note first gets a note for the moment of capture (file == baseline, nothing to review), so
// a rewind to before the agent's edit finds it. Returns true when the history changed.
function remember(filePath, fileText, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (!rec) return false;
  const history = Array.isArray(rec.history) ? rec.history.slice() : [];
  const texts = { ...(rec.texts || {}) };
  const last = history[history.length - 1];
  const before = history.length;
  if (!last || last.capturedAt !== rec.capturedAt) {
    const atCapture = { ...stateOf(rec, rec.existed ? rec.text : null), resolved: false, at: Date.parse(rec.capturedAt) || Date.now(), capture: true };
    if (!sameState(atCapture, last)) history.push(atCapture);
  }
  const now = { ...stateOf(rec, fileText), at: Date.now() };
  if (!sameState(now, history[history.length - 1])) history.push(now);
  if (history.length === before) return false;
  texts[now.base] = rec.text;
  // Keep the newest states, and only the baselines they use, within the size budget.
  let kept = history.slice(-HISTORY_MAX);
  const used = () => [...new Set(kept.map((h) => h.base))];
  const size = () => used().reduce((n, b) => n + Buffer.byteLength(texts[b] || '', 'utf8'), 0);
  while (kept.length > 1 && size() > HISTORY_TEXT_BYTES) kept = kept.slice(1);
  const keptTexts = Object.fromEntries(used().filter((b) => texts[b] !== undefined).map((b) => [b, texts[b]]));
  write(rec, dir, { history: { history: kept.filter((h) => keptTexts[h.base] !== undefined), texts: keptTexts } });
  return true;
}

// The review state the file was in the last time it had content `fileText`, if that differs from its state
// now: { text, existed, resolved, capturedAt, at }, or null. The newest note (the state just before this
// change) doesn't count.
function recall(filePath, fileText, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (!rec || !Array.isArray(rec.history) || rec.history.length < 2) return null;
  const file = hashText(fileText);
  const older = rec.history.slice(0, -1);
  const past = older.filter((h) => h.file === file);
  // The newest state actually seen with that content wins. A capture-moment note (the agent was about to
  // edit) only counts when nothing else had that content: it is a moment inside the agent's turn, while the
  // state seen before it (e.g. "accepted") is what the file was in when the turn began.
  const h = past.filter((x) => !x.capture).pop() || past.pop();
  if (!h) return null;
  const text = (rec.texts || {})[h.base];
  if (text === undefined) return null;
  // `until`: when the file next had other content (the agent's next edit). The rewind went back to before
  // that moment, so review decisions taken since, in any file, belong to the future it undid.
  const next = rec.history.slice(rec.history.indexOf(h) + 1).find((x) => x.file !== h.file);
  const until = next ? next.at : null;
  if (sameState(h, stateOf(rec, fileText))) return null; // already in that state
  return { text, existed: h.existed, resolved: h.resolved, capturedAt: h.capturedAt, at: h.at, until };
}

// When `fileText` is content the file had before its newest noted state (a rewind, even one that leaves the
// review as it is): the moment the file next changed after it had that content, i.e. the edit the rewind
// went back over. null otherwise.
function rewoundUntil(filePath, fileText, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (!rec || !Array.isArray(rec.history) || rec.history.length < 2) return null;
  const file = hashText(fileText);
  const i = rec.history.slice(0, -1).map((h) => h.file).lastIndexOf(file);
  if (i < 0) return null;
  const next = rec.history.slice(i + 1).find((x) => x.file !== file);
  return next ? next.at : null;
}

// The review state the file was in just before `time`, if it still has the content it had then and its state
// has changed since: { text, existed, resolved, capturedAt, at }, or null. For a rewind: a file the rewind
// didn't touch gets back the review it had at the moment the rewind went back to.
function stateAt(filePath, time, fileText, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (!rec || !Array.isArray(rec.history) || !Number.isFinite(time)) return null;
  const then = rec.history.filter((x) => x.at < time).pop();
  if (!then || then.file !== hashText(fileText)) return null; // changed since: not this rewind's to settle
  const text = (rec.texts || {})[then.base];
  if (text === undefined || sameState(then, stateOf(rec, fileText))) return null;
  return { text, existed: then.existed, resolved: then.resolved, capturedAt: then.capturedAt, at: then.at };
}

// remember() with the file as it is on disk now; skipped for files capture() skips.
function rememberFile(filePath, dir = storeDir()) {
  const abs = normalize(filePath);
  if (isSensitive(abs)) return false;
  let text = null;
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > MAX_BYTES) return false;
    const bytes = fs.readFileSync(abs);
    if (bytes.includes(0)) return false;
    text = bytes.toString('utf8');
  } catch { /* missing */ }
  return remember(abs, text, dir);
}

// Put the review back to a recalled state (the history stays as it is).
function restore(filePath, state, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (!rec) return;
  const { resolvedAt: _r, ...rest } = rec;
  write({ ...rest, text: state.text, existed: state.existed, resolved: state.resolved, capturedAt: state.capturedAt,
    ...(state.resolved ? { resolvedAt: new Date().toISOString() } : {}), rewoundAt: Date.now() }, dir);
}

// The baseline takes `text` (an accepted change). Changes are left to review, so it is not resolved.
function update(filePath, text, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (!rec) return;
  write({ ...rec, text, existed: true, resolved: false }, dir);
}

// Nothing left to review: the baseline is the file as it now is (`text`, or null when the file is gone).
function resolve(filePath, text, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (!rec) return;
  write({ ...rec, text: text ?? '', existed: text !== null, resolved: true, resolvedAt: new Date().toISOString() }, dir);
}

function setResolved(filePath, resolved, dir = storeDir()) {
  const rec = read(filePath, dir);
  if (rec && !!rec.resolved !== resolved) write({ ...rec, resolved }, dir);
}

function remove(filePath, dir = storeDir()) {
  try { fs.unlinkSync(recordPath(filePath, dir)); } catch { /* already gone */ }
}

// Drop resolved records older than `days` (nothing left to review or undo there), and unresolved ones older
// than `unresolvedDays` (a review nobody finished; keeping a copy of the file forever isn't worth it).
// Also drop leftovers: invalid records, stale temp / lock files, and shell snapshots whose command never
// reported back (the user denied it, or the agent was stopped).
function prune(days = 7, dir = storeDir(), unresolvedDays = 30) {
  const now = Date.now();
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* no store yet */ }
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      if (n.endsWith('.json')) {
        let rec = null;
        try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* being written, or junk */ }
        if (!valid(rec, n)) { if (now - fs.statSync(file).mtimeMs > 60000) fs.unlinkSync(file); continue; }
        const at = Date.parse((rec.resolved && rec.resolvedAt) || rec.capturedAt) || 0;
        if (now - at > (rec.resolved ? days : unresolvedDays) * 86400000) fs.unlinkSync(file);
      } else if (/\.(tmp|lock)$/.test(n) && now - fs.statSync(file).mtimeMs > 60000) {
        fs.unlinkSync(file);
      }
    } catch { /* gone */ }
  }
  for (const [sub, ms] of [['bash', 3600000], ['eol-skip', 86400000]]) {
    const d = path.join(path.dirname(dir), sub);
    let list = [];
    try { list = fs.readdirSync(d); } catch { continue; }
    for (const n of list) {
      try { if (now - fs.statSync(path.join(d, n)).mtimeMs > ms) fs.unlinkSync(path.join(d, n)); } catch { /* gone */ }
    }
  }
}

function all(dir = storeDir()) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const n of names) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (valid(rec, n)) out.push(rec);
    } catch { /* being written */ }
  }
  return out;
}

module.exports = {
  storeDir, dataRoot, mkdirPrivate, writeAtomic, isSensitive, normalize, recordPath, capture, captureText,
  read, write, update, resolve, setResolved, remove, prune, all, remember, rememberFile, recall, rewoundUntil, stateAt, restore, hashText, sessionsOf, MAX_BYTES,
};
