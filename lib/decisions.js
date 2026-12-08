'use strict';
// Fork addition: what the user decided about an agent's changes (Keep / Undo), so the agent hears about it
// at the user's next message instead of only noticing (if at all) that a file changed.
//
// The extension writes decisions to journal.json; the Claude Code / Codex hook (UserPromptSubmit) reads the
// ones for its session that it hasn't passed on yet, adds them to the agent's context, and notes them as told in
// told-<session hash>.json. The extension is the only writer of the journal and the hook the only writer
// of the told files, each with atomic writes. Everything is private (0700 / 0600), like the baselines, and
// entries older than a day are dropped.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const KEEP_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 200;
const MAX_TOLD = 500;
const MAX_LINES = 6; // per side of one change in the text for the agent
const MAX_HUNKS = 8; // per file
const MAX_CHARS = 6000; // the whole text for the agent

function dir() {
  return process.env.CHANGE_REVIEW_DECISIONS_DIR || path.join(store.dataRoot(), 'decisions');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function journalFile(d = dir()) { return path.join(d, 'journal.json'); }

function toldFile(session, d = dir()) {
  return path.join(d, `told-${crypto.createHash('sha256').update(String(session)).digest('hex').slice(0, 32)}.json`);
}

function entries(d = dir()) {
  const j = readJson(journalFile(d), null);
  return j && Array.isArray(j.entries) ? j.entries.filter((e) => e && typeof e.id === 'string') : [];
}

function save(list, d = dir()) {
  store.mkdirPrivate(d);
  const now = Date.now();
  const kept = list.filter((e) => now - e.at < KEEP_MS).slice(-MAX_ENTRIES);
  store.writeAtomic(journalFile(d), JSON.stringify({ entries: kept }));
}

function toldIds(session, d = dir()) {
  const t = readJson(toldFile(session, d), null);
  return new Set(t && Array.isArray(t.ids) ? t.ids : []);
}

// Told to any session already? (Then it can't be taken back silently.)
function told(id, d = dir()) {
  let names = [];
  try { names = fs.readdirSync(d).filter((n) => /^told-[0-9a-f]{32}\.json$/.test(n)); } catch { return false; }
  return names.some((n) => { const t = readJson(path.join(d, n), null); return !!(t && Array.isArray(t.ids) && t.ids.includes(id)); });
}

// Add a decision: { path, action: 'undid' | 'kept' | 'restored' | 'checkpoint', sessions, hunks, deleted, prompt, files }.
// Returns its id.
function add(entry, d = dir()) {
  const id = crypto.randomBytes(8).toString('hex');
  save([...entries(d), { ...entry, id, at: Date.now() }], d);
  return id;
}

// Take a decision out (the user took it back) unless an agent was already told; returns whether it was.
function drop(id, d = dir()) {
  if (told(id, d)) return false;
  const list = entries(d);
  const next = list.filter((e) => e.id !== id);
  if (next.length !== list.length) save(next, d);
  return true;
}

// A rewind to `time`: decisions taken since then that no agent was told about are undone with it.
function dropSince(time, d = dir()) {
  if (!Number.isFinite(time)) return 0;
  const list = entries(d);
  const next = list.filter((e) => e.at < time || told(e.id, d));
  if (next.length !== list.length) save(next, d);
  return list.length - next.length;
}

// Decisions about this session's changes that it hasn't been told about, oldest first.
function pending(session, d = dir()) {
  if (typeof session !== 'string' || !session) return [];
  const seen = toldIds(session, d);
  return entries(d).filter((e) => Array.isArray(e.sessions) && e.sessions.includes(session) && !seen.has(e.id));
}

function markTold(session, ids, d = dir()) {
  if (!ids.length) return;
  store.mkdirPrivate(d);
  const all = [...toldIds(session, d), ...ids].slice(-MAX_TOLD);
  store.writeAtomic(toldFile(session, d), JSON.stringify({ ids: all }));
}

// ---------- the text the agent gets ----------

// One line of text: no line breaks (\n, \r, U+2028/2029) or other control characters, from a file name or a code line.
const clean = (s) => String(s).replace(/[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/g, ' ');

function shown(file, cwd) {
  const rel = cwd ? path.relative(cwd, file) : '';
  return clean(rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file);
}

function lineList(hunks) {
  const at = hunks.map((h) => h.line);
  return at.length === 1 ? `line ${at[0]}` : `lines ${at.join(', ')}`;
}

function block(lines, sign) {
  const out = lines.slice(0, MAX_LINES).map((l) => `    ${sign} ${clean(l)}`);
  if (lines.length > MAX_LINES) out.push(`    ${sign} … (${lines.length - MAX_LINES} more lines)`);
  return out;
}

function describe(e, cwd) {
  if (e.action === 'checkpoint') {
    const list = (Array.isArray(e.files) ? e.files : []).filter((f) => typeof f === 'string');
    const names = list.slice(0, 12).map((f) => shown(f, cwd)).join(', ') + (list.length > 12 ? `, and ${list.length - 12} more` : '');
    return [`- The user restored the files to how they were before your turn that began with "${clean(e.prompt || '').slice(0, 160)}":`
      + ` everything you changed from that turn on was undone in ${names || 'those files'}. Read these files again before editing them.`];
  }
  const name = shown(e.path, cwd);
  const hunks = Array.isArray(e.hunks) ? e.hunks : [];
  if (e.action === 'kept') return [`- ${name}: kept your change${hunks.length === 1 ? '' : 's'}${hunks.length ? ` (${lineList(hunks)})` : ''}.`];
  if (e.action === 'restored') return [`- ${name}: put back your change${hunks.length === 1 ? '' : 's'} it had undone${hunks.length ? ` (${lineList(hunks)})` : ''}.`];
  if (e.deleted) return [`- ${name}: undid it: this file you created was deleted.`];
  const out = [`- ${name}: UNDID your change${hunks.length === 1 ? '' : 's'} (${lineList(hunks) || 'whole file'}):`];
  for (const h of hunks.slice(0, MAX_HUNKS)) {
    out.push(`  at line ${h.line}:`);
    out.push(...block(h.theirs || [], '-'), ...block(h.now || [], '+'));
  }
  if (hunks.length > MAX_HUNKS) out.push(`  … and ${hunks.length - MAX_HUNKS} more changes in this file`);
  return out;
}

// The note for the agent, or '' when there is nothing to tell.
function text(list, cwd) {
  if (!list.length) return '';
  const head = 'Keep or Undo: since your last turn the user reviewed your edits in their editor.'
    + ' "-" lines are what you wrote and the user removed, "+" lines are what is there now.';
  const lines = [head];
  for (const e of list) lines.push(...describe(e, cwd));
  lines.push('Treat undone changes as rejected: do not make them again unless the user asks for them.');
  let out = lines.join('\n');
  if (out.length > MAX_CHARS) out = out.slice(0, MAX_CHARS) + '\n… (more decisions: read the files for their current content)';
  return out;
}

module.exports = { dir, entries, add, drop, dropSince, pending, markTold, told, text };
