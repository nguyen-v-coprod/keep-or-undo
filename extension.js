'use strict';
// Keep or Undo: every change Claude made to a file, shown in the file itself with
// Accept / Reject per change, against the file as it was before Claude's first edit
// (recorded by the PreToolUse hook in hook/capture.js).
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./lib/store');
const shell = require('./lib/bash');
const D = require('./lib/diff');
const filesView = require('./lib/filesView');
const fileFilter = require('./lib/fileFilter');
const decisions = require('./lib/decisions');
const turns = require('./lib/turns');
const hookSetup = require('./hook/setup');
const codexHookSetup = require('./hook/codex/setup');

const CONTROLLER_ID = 'keep-or-undo';
const BASE_SCHEME = 'agentreview-base';
// One side of what one message changed in one file (the checkpoint list): read-only, never a review.
const TURN_SCHEME = 'agentreview-turn';
const MAX_THREADS_PER_FILE = 150;
const MAX_OLD_LINES_SHOWN = 40;
const IS_MAC = process.platform === 'darwin';
const LINK_COMMANDS = ['agentReview.acceptChange', 'agentReview.rejectChange', 'agentReview.compare'];

// Key labels shown on the links. "cursor" (default) uses Ctrl+Y / Ctrl+N (⌘Y / ⌘N) like Cursor, bound only
// while the cursor is in a change; "chords" uses keys that are not VS Code defaults; "single" (Mac only)
// uses ⌘Y / ⌘N and ⌘⏎ / ⌘⌫ in a review.
function keyLabels() {
  const keymap = config().get('keymap', 'cursor');
  if (keymap === 'cursor') {
    return IS_MAC
      ? { accept: '⌘Y', reject: '⌘N', acceptFile: '⌘⏎', rejectFile: '⌘K ⌘⌫' }
      : { accept: 'Ctrl+Y', reject: 'Ctrl+N', acceptFile: 'Ctrl+⏎', rejectFile: 'Alt+⌫' };
  }
  if (IS_MAC && keymap === 'single') {
    return { accept: '⌘Y', reject: '⌘N', acceptFile: '⌘⏎', rejectFile: '⌘⌫' };
  }
  return IS_MAC
    ? { accept: '⌃⌘Y', reject: '⌃⌘N', acceptFile: '⌘K ⌘⏎', rejectFile: '⌘K ⌘⌫' }
    : { accept: 'Alt+Y', reject: 'Alt+N', acceptFile: 'Alt+Enter', rejectFile: 'Alt+Backspace' };
}

/** fsPath -> { rec, text, hunks } for every file with changes to review. */
const files = new Map();
/** Accept / Reject actions, each a list of { fsPath, recBefore, textBefore, recAfter, textAfter }. */
const undoStack = [];
const redoStack = [];
/** fsPath -> writes in progress by this extension, so its own edits aren't taken for Claude's or the user's. */
const writing = new Map();
/** fsPath -> baseline text last shown on the left of the review diff. */
const lastBase = new Map();
/** Files the user chose to see as a plain editor instead of the review diff (this window only). */
const plainOptOut = new Set();
let baseChanged;
let syncingTabs = false;
let syncAgain = false;
/** fsPath -> CommentThread[] currently shown. */
const threadsByFile = new Map();
/** CommentThread -> { fsPath, key } */
const threadTarget = new WeakMap();
/** fsPath -> Claude's edits that reached the file while it was open, as { before, after } text digests.
 *  VS Code reloads such a file from disk and puts the reload on the editor's undo stack, but only
 *  Accept / Reject may take Claude's changes back, so an undo of one is put straight back. */
const reloads = new Map();
/** fsPath -> the open document's text after the last change seen (files with a record only). */
const lastText = new Map();
/** Paths with a record, as of the last refreshAll (or a reload seen since). */
let recorded = new Set();
/** Files whose undo is being checked (and Claude's edit put back), so its middle state is ignored. */
const guarding = new Set();
/** Files whose unresolved record has differed from the file: Claude's edit has landed. */
const landed = new Set();
/** fsPath -> reloads seen while the file had no open review, as { after, at }. A Bash command's changes
 *  are recorded when it has finished, which can be after VS Code has reloaded the file. */
const early = new Map();
const EARLY_MS = 60000;
let undoChain = Promise.resolve();

let controller, addedDeco, removedDeco, addedMark, removedMark, statusItem, codeLensEmitter, baseProvider, turnProvider, nav;
const timers = new Map();

function key(h) {
  return `${h.oldStart}:${h.oldLines.length}:${h.newStart}:${h.newLines.length}`;
}

function config() {
  return vscode.workspace.getConfiguration('agentReview');
}

function openDoc(fsPath) {
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.uri.fsPath === fsPath);
}

function currentText(fsPath) {
  const doc = openDoc(fsPath);
  // A deleted file can stay open, unchanged, in an editor: it has no text any more.
  if (doc && (doc.isDirty || fs.existsSync(fsPath))) return doc.getText();
  try { return fs.readFileSync(fsPath, 'utf8'); } catch { return null; }
}

// The text an undo of one of this window's Rejects brings back.
function undoesReject(fsPath, text) {
  return undoStack.some((s) => !s.acceptLike && s.items.some((it) => it.fsPath === fsPath && it.textBefore === text));
}

// ---------- rewinds (fork addition) ----------
// Claude Code's rewind (and any checkpoint restore) puts files back without a tool call, so no hook sees it.
// Every state a file under review goes through is noted in its record (store.remember: content hash + review
// state). When the file then changes on disk while no agent is editing it, and its new content is one it
// had before, the review goes back to the state it was in then: pending changes come back as pending,
// reviewed ones stay reviewed. A change matching no earlier state is left alone, as before.
const AGENT_QUIET_MS = 15000;

// The file's text on disk (null: missing; undefined: can't tell or not reviewable).
function diskText(fsPath) {
  try {
    const bytes = fs.readFileSync(fsPath);
    return bytes.length > store.MAX_BYTES || bytes.includes(0) ? undefined : bytes.toString('utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? null : undefined;
  }
}

function under(root, fsPath) {
  const rel = path.relative(store.normalize(root), store.normalize(fsPath));
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// An agent is changing this file right now: it touched the record moments ago, or a shell command is
// running in the repository holding it.
function agentBusy(rec, fsPath) {
  if (rec.agentAt && Date.now() - rec.agentAt < AGENT_QUIET_MS) return true;
  try { return shell.running().some((root) => under(root, fsPath)); } catch { return false; }
}

function noteState(fsPath) {
  const disk = diskText(fsPath);
  if (disk !== undefined) try { store.remember(fsPath, disk); } catch { /* only rewinds depend on it */ }
}

function trackHistory(fsPath) {
  if (writing.has(fsPath) || guarding.has(fsPath)) return;
  const rec = store.read(fsPath);
  if (!rec) return;
  const disk = diskText(fsPath);
  if (disk === undefined) return;
  const history = rec.history || [];
  const last = history[history.length - 1];
  if (last && last.file !== store.hashText(disk) && !agentBusy(rec, fsPath)) {
    const past = store.recall(fsPath, disk);
    // Back to an earlier content (Claude Code's rewind): also what its shell commands changed since, even
    // when the review itself stays as it is (nothing had been kept or undone).
    if (!savedHere(fsPath)) completeRewind(fsPath, past ? past.until : store.rewoundUntil(fsPath, disk));
    if (past) {
      store.restore(fsPath, past);
      const others = savedHere(fsPath) ? 0 : rewindOthers(fsPath, past.until);
      vscode.window.setStatusBarMessage(`Keep or Undo: ${path.basename(fsPath)} went back to an earlier version, so its review is back to how it was then`
        + (others ? `, and so ${others === 1 ? 'is 1 other file' : `are ${others} other files`}.` : '.'), 6000);
    }
  }
  try { store.remember(fsPath, disk); } catch { /* only rewinds depend on it */ }
}

// A rewind (Claude Code's, a checkpoint restore) goes back to a moment: Keep / Undo decisions taken since, on
// any file, are undone with it, not only on the files whose content it put back. A file the rewind didn't
// touch, and that still has the content it had then, gets its review from that moment (a change kept since
// is pending again). Several files rewound together go back to the earliest of their moments.
let lastRewind = null;
function rewindOthers(except, until) {
  if (!Number.isFinite(until)) return 0;
  const now = Date.now();
  // One rewind writes all its files within moments; a second rewind a while later is a separate one.
  const time = lastRewind && now - lastRewind.when < 1000 ? Math.min(lastRewind.time, until) : until;
  lastRewind = { time, when: now };
  try { decisions.dropSince(time); } catch { /* not told yet: nothing else depends on it */ }
  let n = 0;
  for (const rec of store.all()) {
    const p = rec.path;
    if (p === except || !inScope(p) || writing.has(p) || guarding.has(p)) continue;
    const disk = diskText(p);
    if (disk === undefined) continue;
    const then = store.stateAt(p, time, disk);
    if (!then) continue;
    store.restore(p, then);
    try { store.remember(p, disk); } catch { /* noted at the next refresh */ }
    n++;
  }
  if (n) later('rewound', () => { refreshAll(); renderAll(); }, 50);
  return n;
}

// The user saving a file back to an earlier content (undo, then save) puts that file's review back, but is
// not a rewind of everything else.
const saves = new Map();
function savedHere(fsPath) {
  const at = saves.get(fsPath);
  return at !== undefined && Date.now() - at < 3000;
}

// ---------- checkpoints (fork addition) ----------
// The hooks note, for each message you send, what every file the agent then changes looked like before
// (lib/turns.js). Restore puts them all back to that moment: edited files get their content back, files
// created since are deleted (to the trash), files deleted since come back. Shell commands are included
// in git repositories. Claude Code's own rewind puts back only what its edit tools changed; when the
// extension sees such a rewind, it offers to put back what shell commands changed since that point too.
/** fsPath -> { hash, at }: content this extension's Restore / Redo wrote, so that change isn't taken for a rewind. */
const ownWrites = new Map();
function wroteHere(fsPath, text) { ownWrites.set(fsPath, { hash: store.hashText(text), at: Date.now() }); }
function isOwnWrite(fsPath) {
  const w = ownWrites.get(fsPath);
  if (!w || Date.now() - w.at > 60000) { ownWrites.delete(fsPath); return false; }
  const disk = diskText(fsPath);
  return disk !== undefined && store.hashText(disk) === w.hash;
}
let lastRestore = null; // { label, session, time, when, files: [{ path, bytes (Buffer) or null }] }: what Redo puts back
let pendingRewind = null;

function checkpointsOn() { return config().get('checkpoints', true) !== false; }

function shortPrompt(t) {
  const p = t.prompt || 'a message sent before the hook was set up';
  return p.length > 60 ? p.slice(0, 59) + '…' : p;
}

// What putting `session`'s files in this window back to `time` would do: [{ path, before, now, changedSince, dirty }].
// Files already as they were then are left out.
function restorePlan(session, time) {
  let p;
  try { p = turns.plan(session, time); } catch { return []; }
  const out = [];
  const mine = windowSessions.has(session) && outsideOn();
  for (const f of p.files) {
    if (!mine && !inScope(f.path)) continue;
    if (placeGone(f.path)) continue;
    const now = diskText(f.path);
    if (now === f.before) continue;
    if (now === undefined && f.before !== null) continue; // binary or unreadable now: can't put text back safely
    const doc = openDoc(f.path);
    out.push({ path: f.path, before: f.before, now,
      changedSince: f.after !== undefined && now !== undefined && turns.stateHash(now) !== f.after,
      dirty: !!(doc && doc.isDirty) });
  }
  return out;
}

function describeRestore(items) {
  const name = (it) => vscode.workspace.asRelativePath(it.path);
  const groups = [
    ['Put back', items.filter((it) => it.before !== null && it.now !== null)],
    ['Delete (created since)', items.filter((it) => it.before === null)],
    ['Bring back (deleted since)', items.filter((it) => it.before !== null && it.now === null)],
  ];
  return groups.filter(([, l]) => l.length).map(([t, l]) => `${t}: ${l.map(name).join(', ')}`).join('\n');
}

// Write the files back. Unsaved editors are left alone. Returns the files written.
async function applyRestore(items, label, session, time) {
  const redo = [];
  const done = [];
  for (const it of items) {
    if (it.dirty) continue;
    const uri = vscode.Uri.file(it.path);
    let bytes = null;
    try { bytes = fs.readFileSync(it.path); } catch { /* missing */ }
    try {
      wroteHere(it.path, it.before);
      if (it.before === null) {
        if (bytes !== null) await vscode.workspace.fs.delete(uri, { useTrash: true });
      } else {
        fs.mkdirSync(path.dirname(it.path), { recursive: true });
        await vscode.workspace.fs.writeFile(uri, Buffer.from(it.before, 'utf8'));
      }
      redo.push({ path: it.path, bytes });
      done.push(it.path);
    } catch { /* reported below */ }
  }
  if (done.length) lastRestore = { label, session, time, when: Date.now(), files: redo };
  later('restored', () => { refreshAll(); renderAll(); }, 300);
  return done;
}

function restoredMessage(done, total, label) {
  const skipped = total - done.length;
  const msg = `Keep or Undo: restored ${done.length} file${done.length === 1 ? '' : 's'} to before “${label}”`
    + (skipped ? ` (${skipped} left as ${skipped === 1 ? 'it is' : 'they are'}: unsaved or not writable)` : '') + '.';
  vscode.window.showInformationMessage(msg, 'Redo').then((pick) => { if (pick === 'Redo') redoRestore(); });
}

// Restore button / command: every file the session changed from that message on, back to before it.
async function restoreCheckpoint(id) {
  if (typeof id !== 'string') {
    const list = checkpointsState().list.filter((c) => !c.undone);
    if (!list.length) { vscode.window.showInformationMessage('Keep or Undo: no checkpoints with file changes in this window yet.'); return; }
    const pick = await vscode.window.showQuickPick(list.map((c) => ({ label: c.prompt, description: `${c.agent} · ${c.files} file${c.files === 1 ? '' : 's'} · ${new Date(c.at).toLocaleString()}`, id: c.id })),
      { title: 'Restore files to before which message?' });
    if (!pick) return;
    id = pick.id;
  }
  let t;
  try { t = turns.list().find((x) => x.id === id); } catch { /* none */ }
  if (!t) return;
  const items = restorePlan(t.session, t.at);
  const label = shortPrompt(t);
  if (!items.length) { vscode.window.showInformationMessage(`Keep or Undo: the files are already as they were before “${label}”.`); return; }
  const changed = items.filter((it) => it.changedSince && !it.dirty).map((it) => vscode.workspace.asRelativePath(it.path));
  const dirty = items.filter((it) => it.dirty).map((it) => vscode.workspace.asRelativePath(it.path));
  const detail = [describeRestore(items.filter((it) => !it.dirty)),
    changed.length ? `Changed since by you or another tool (those changes are lost): ${changed.join(', ')}` : '',
    dirty.length ? `Unsaved in an editor, left as they are: ${dirty.join(', ')}` : '',
    'Redo puts them back as they are now.'].filter(Boolean).join('\n\n');
  const ok = await vscode.window.showWarningMessage(`Restore ${items.length - dirty.length} file${items.length - dirty.length === 1 ? '' : 's'} to how they were before “${label}”?`,
    { modal: true, detail }, 'Restore');
  if (ok !== 'Restore') return;
  const done = await applyRestore(items, label, t.session, t.at);
  if (done.length && config().get('tellAgent', true)) {
    try { decisions.add({ path: t.cwd || done[0], action: 'checkpoint', sessions: [t.session], prompt: t.prompt, files: done }); } catch { /* see journal() */ }
  }
  restoredMessage(done, items.length, label);
}

async function redoRestore() {
  const r = lastRestore;
  if (!r) return;
  lastRestore = null;
  for (const f of r.files) {
    const uri = vscode.Uri.file(f.path);
    wroteHere(f.path, f.bytes === null ? null : f.bytes.toString('utf8'));
    try {
      if (f.bytes === null) { if (fs.existsSync(f.path)) await vscode.workspace.fs.delete(uri, { useTrash: true }); }
      else { fs.mkdirSync(path.dirname(f.path), { recursive: true }); await vscode.workspace.fs.writeFile(uri, f.bytes); }
    } catch { /* left as it is */ }
  }
  later('restored', () => { refreshAll(); renderAll(); }, 300);
  vscode.window.setStatusBarMessage(`Keep or Undo: files put back as they were before the restore of “${r.label}”.`, 6000);
}

// Claude Code put back a file its edit tools changed (a rewind) to how it was before `until`. Its rewind
// doesn't cover shell commands: offer to put back what they changed in that session since then too.
function completeRewind(fsPath, until) {
  if (!Number.isFinite(until) || isOwnWrite(fsPath) || !checkpointsOn()) return;
  const mode = config().get('completeRewind', 'ask');
  if (mode === 'never') return;
  let all;
  try { all = turns.list(); } catch { return; }
  const abs = store.normalize(fsPath);
  const t = all.filter((x) => x.source === 'claude' && Object.prototype.hasOwnProperty.call(x.files, abs) && x.at <= until).pop();
  if (!t) return;
  // One rewind writes all its files within moments: go back to the earliest message they point at.
  if (!pendingRewind || pendingRewind.session !== t.session || t.at < pendingRewind.turn.at) pendingRewind = { session: t.session, turn: t };
  later('completeRewind', () => { const p = pendingRewind; pendingRewind = null; if (p) finishRewind(p.turn, mode); }, 800);
}

async function finishRewind(t, mode) {
  // Files Claude already put back match, and are left out; so are files changed since by someone else.
  const all = restorePlan(t.session, t.at);
  const items = all.filter((it) => !it.changedSince && !it.dirty);
  if (!items.length) return;
  const label = shortPrompt(t);
  const names = items.map((it) => vscode.workspace.asRelativePath(it.path));
  if (mode !== 'always') {
    const pick = await vscode.window.showInformationMessage(
      `Keep or Undo: Claude Code's rewind to before “${label}” didn't put back ${items.length === 1 ? 'a file' : `${items.length} files`} its shell commands changed: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ', …' : ''}. Put ${items.length === 1 ? 'it' : 'them'} back too?`,
      'Put Back', 'Always', 'Not Now');
    if (pick === 'Always') await config().update('completeRewind', 'always', vscode.ConfigurationTarget.Global).then(undefined, () => {});
    else if (pick !== 'Put Back') return;
  }
  const fresh = restorePlan(t.session, t.at).filter((it) => !it.changedSince && !it.dirty);
  const done = await applyRestore(fresh, label, t.session, t.at);
  if (done.length) restoredMessage(done, fresh.length, label);
}

// The files of a checkpoint this window shows: all of them for a session working here, else those in scope.
function turnPaths(t) {
  return windowSessions.has(t.session) && outsideOn() ? Object.keys(t.files) : Object.keys(t.files).filter((p) => inScope(p));
}

// The list under the files: this window's checkpoints with file changes, newest first.
function checkpointsState() {
  if (!checkpointsOn()) return { list: [], redo: null };
  let all = [];
  try { all = turns.list(); } catch { /* none yet */ }
  const counts = turnPaths;
  const list = all.filter((t) => counts(t).length).reverse().slice(0, 30).map((t) => ({
    id: t.id, prompt: t.prompt || '(message from before the hook was set up)', at: t.at,
    agent: t.source === 'codex' ? 'Codex' : 'Claude Code',
    files: counts(t).length,
    undone: !!(lastRestore && lastRestore.session === t.session && t.at >= lastRestore.time && t.at < lastRestore.when),
  }));
  return { list, redo: lastRestore ? lastRestore.label : null };
}

// ---------- what one message changed ----------
// A checkpoint row unfolds into the files its message changed, with +added -removed, and each opens as a
// read-only diff of that message's change alone (the review shows every pending change, from all messages).
// No Keep / Undo there: keeping is about the file as it is now, and undoing one message's change under later
// ones would be a merge.

function findTurn(id) {
  if (typeof id !== 'string' || !checkpointsOn()) return null;
  let all = [];
  try { all = turns.list(); } catch { return null; }
  const t = all.find((x) => x.id === id);
  return t && turnPaths(t).length ? t : null;
}

// The message's change to one file of a shown checkpoint: { before, after } (see turns.turnFile), or null.
function turnChange(t, fsPath) {
  if (!t || !turnPaths(t).includes(fsPath)) return null;
  return turns.turnFile(t, fsPath, currentText(fsPath));
}

const turnCounts = new Map(); // `${before hash}|${after hash}` → { added, removed }: a saved content never changes
function turnFilesState(t) {
  const paths = turnPaths(t).sort((x, y) => vscode.workspace.asRelativePath(x).localeCompare(vscode.workspace.asRelativePath(y)));
  const rels = paths.map((p) => vscode.workspace.asRelativePath(p));
  const names = filesView.displayNames(rels);
  return paths.map((p, i) => {
    const f = t.files[p];
    const change = turnChange(t, p);
    const available = !!change && change.before !== undefined && change.after !== undefined;
    let counts = { added: 0, removed: 0 };
    if (available) {
      const k = `${f.before}|${f.after}`;
      counts = turnCounts.get(k) || (() => {
        let added = 0, removed = 0;
        for (const h of D.hunksOf(change.before ?? '', change.after ?? '')) { added += h.newLines.length; removed += h.oldLines.length; }
        const c = { added, removed };
        if (turnCounts.size > 2000) turnCounts.clear();
        turnCounts.set(k, c);
        return c;
      })();
    }
    return {
      path: p, rel: rels[i], name: names[i], ...counts, available,
      created: f.before === null, deleted: f.after === null, where: whereOutside(p),
      icon: filesView.iconFor(path.basename(p)),
    };
  });
}

function turnUri(t, fsPath, side) {
  return vscode.Uri.file(fsPath).with({ scheme: TURN_SCHEME, query: `${t.id}.${side}` });
}

async function openTurnFile(id, fsPath) {
  const t = findTurn(id);
  const change = turnChange(t, fsPath);
  if (!change) return;
  if (change.before === undefined || change.after === undefined) {
    vscode.window.showInformationMessage(`Keep or Undo: what this message changed in ${path.basename(fsPath)} wasn't saved (a message from before this version, or a file too large). Restore still works.`);
    return;
  }
  const prompt = (t.prompt || 'message').replace(/\s+/g, ' ');
  const short = prompt.length > 40 ? prompt.slice(0, 39) + '…' : prompt;
  await vscode.commands.executeCommand('vscode.diff', turnUri(t, fsPath, 'before'), turnUri(t, fsPath, 'after'),
    `${path.basename(fsPath)} — “${short}”`, { preview: true });
}

// Recompute one file's changes. The record is kept even when nothing differs: the hook writes it just
// before Claude's edit lands, and an undo can bring changes back.
function refresh(fsPath) {
  trackHistory(fsPath);
  computeChanges(fsPath);
  const rec = store.read(fsPath);
  // Reloads seen before the record came: they were Claude's, starting from the recorded text.
  const seen = early.get(fsPath);
  if (seen && rec && !rec.resolved) {
    early.delete(fsPath);
    let before = digest(rec.text);
    for (const r of seen) if (Date.now() - r.at < EARLY_MS) { addReload(fsPath, before, r.after); before = r.after; }
  }
  // The left side of an open review diff follows the baseline (an Accept changes it).
  const base = rec ? baseText(fsPath, rec) : undefined;
  if (lastBase.get(fsPath) !== base) {
    if (base === undefined) lastBase.delete(fsPath); else lastBase.set(fsPath, base);
    if (baseChanged) baseChanged.fire(baseUri(fsPath));
  }
}

function computeChanges(fsPath) {
  const rec = store.read(fsPath);
  if (!rec) { files.delete(fsPath); return; }
  if (placeGone(fsPath)) { store.remove(fsPath); files.delete(fsPath); return; }
  const text = currentText(fsPath);
  if (text === null && !rec.existed) { files.delete(fsPath); return; } // Claude's new file isn't written yet
  let hunks = D.hunksOf(rec.text, text ?? '');
  if (hunks.length && rec.resolved) {
    // Everything was reviewed. Only an undo of a Reject brings Claude's change back; anything else (the
    // user's typing or undo, git, another window) is not Claude's. The hook re-records before Claude's next edit.
    if (undoesReject(fsPath, text)) store.setResolved(fsPath, false);
    else hunks = [];
  }
  if (hunks.length === 0) { files.delete(fsPath); plainOptOut.delete(fsPath); preloaded.delete(fsPath); return; } // the next agent edit opens as a review again
  landed.add(fsPath);
  files.set(fsPath, { rec: store.read(fsPath), text, hunks });
  preload(fsPath);
}

// Load the earlier version (the review's left side) and the file as soon as a file has changes, not when its
// review opens: the review then shows at once, like it does from the Agent Changes panel.
const preloaded = new Set();
function preload(fsPath) {
  if (preloaded.has(fsPath)) return;
  preloaded.add(fsPath);
  for (const uri of [baseUri(fsPath), vscode.Uri.file(fsPath)]) {
    Promise.resolve().then(() => vscode.workspace.openTextDocument(uri)).catch(() => {});
  }
}

// After an Accept or Reject: a file with nothing left to review is marked resolved.
function settle(fsPath) {
  refresh(fsPath);
  if (!files.has(fsPath)) {
    const rec = store.read(fsPath);
    if (rec && !rec.resolved) store.resolve(fsPath, currentText(fsPath));
    landed.delete(fsPath);
  }
}

// Which files this window reviews, accepts and rejects. Upstream acted on every record on the machine, so
// Reject All in one window rewrote files in other projects, and a planted record could point Reject at any
// path. Here it is, like Cursor, every file this window's agents changed:
// - files in the window's workspace folders (or open in one of its editors);
// - and files anywhere else (a git worktree, a temp folder) changed by an agent session that worked in this
//   workspace: one that has a message here (its working folder was in the workspace) or a reviewed file in
//   it. Other projects' sessions stay out. agentReview.includeOutsideWorkspace turns the second part off.
let windowSessions = new Set();

function inWorkspace(fsPath) {
  if (typeof fsPath !== 'string' || !path.isAbsolute(fsPath)) return false;
  const norm = store.normalize(fsPath);
  for (const f of vscode.workspace.workspaceFolders || []) {
    if (f.uri.scheme !== 'file') continue;
    const rel = path.relative(store.normalize(f.uri.fsPath), norm);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return true;
  }
  return false;
}

function outsideOn() { return config().get('includeOutsideWorkspace', true) !== false; }

// `rec`: the file's record when the caller has it (undefined: read it).
function inScope(fsPath, rec) {
  if (typeof fsPath !== 'string' || !path.isAbsolute(fsPath)) return false;
  if (inWorkspace(fsPath) || openDoc(fsPath)) return true;
  if (!outsideOn() || !windowSessions.size) return false;
  const r = rec === undefined ? store.read(fsPath) : rec;
  return !!r && store.sessionsOf(r).some((x) => windowSessions.has(x));
}

// The agent sessions that worked in this workspace (see inScope).
function findWindowSessions(recs) {
  const out = new Set();
  for (const rec of recs) if (inWorkspace(rec.path)) for (const x of store.sessionsOf(rec)) out.add(x);
  try { for (const t of turns.list()) if (t.cwd && (inWorkspace(t.cwd) || isWorkspaceFolder(t.cwd))) out.add(t.session); } catch { /* no checkpoints */ }
  return out;
}

function isWorkspaceFolder(dir) {
  const norm = store.normalize(dir);
  return (vscode.workspace.workspaceFolders || []).some((f) => f.uri.scheme === 'file' && store.normalize(f.uri.fsPath) === norm);
}

// Where a file outside the workspace is, in a word or two for the list: the worktree's name, "temp", or its folder.
function whereOutside(fsPath) {
  return inWorkspace(fsPath) ? '' : outsidePlace(fsPath).label;
}

// The folder a file outside the workspace lives in, as a whole: the worktree, the folder made in the temp
// folder, else the file's own folder; and its label for the list.
function outsidePlace(fsPath) {
  const wt = /^(.*[\\/](?:\.claude[\\/]worktrees|\.worktrees|worktrees)[\\/]([^\\/]+))[\\/]/.exec(fsPath);
  if (wt) return { root: wt[1], label: `worktree ${wt[2]}` };
  for (const tmp of new Set([os.tmpdir(), '/tmp'])) {
    const rel = path.relative(tmp, fsPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const top = rel.split(/[\\/]/)[0];
      return { root: top === rel ? path.dirname(fsPath) : path.join(tmp, top), label: 'temp' };
    }
  }
  return { root: path.dirname(fsPath), label: path.basename(path.dirname(fsPath)) };
}

// A file outside the workspace whose worktree or temp folder was removed since (a merged worktree, a cleaned
// temp folder): nothing there to review, and putting it back would bring back one file of a folder that's gone.
function placeGone(fsPath) {
  if (inWorkspace(fsPath) || openDoc(fsPath)) return false;
  try { return !fs.statSync(outsidePlace(fsPath).root).isDirectory(); } catch { return true; }
}

function refreshAll() {
  const seen = new Set();
  const recs = store.all();
  windowSessions = findWindowSessions(recs);
  for (const rec of recs) {
    if (!inScope(rec.path, rec)) continue;
    seen.add(rec.path); refresh(rec.path);
  }
  for (const p of [...files.keys()]) if (!seen.has(p)) files.delete(p);
  recorded = seen;
  for (const p of seen) {
    const doc = openDoc(p);
    if (doc && !lastText.has(p)) lastText.set(p, doc.getText());
  }
  for (const [p, list] of early) if (Date.now() - list[list.length - 1].at > EARLY_MS) early.delete(p);
}

function later(id, fn, ms = 150) {
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => { timers.delete(id); fn(); }, ms));
}

// ---------- rendering ----------

// Clickable Accept / Reject for one change (in the hover and the bar), and the old lines when the
// view doesn't already show them in red.
function actionMarkdown(fsPath, h, withOld, languageId) {
  const md = new vscode.MarkdownString('', true);
  md.isTrusted = { enabledCommands: LINK_COMMANDS };
  const arg = encodeURIComponent(JSON.stringify([{ fsPath, key: key(h) }]));
  const KEYS = keyLabels();
  md.appendMarkdown(`[$(discard) Undo ${KEYS.reject}](command:agentReview.rejectChange?${arg})`
    + `&nbsp;&nbsp;·&nbsp;&nbsp;[$(check) Keep ${KEYS.accept}](command:agentReview.acceptChange?${arg})`);
  if (withOld && h.oldLines.length) {
    const shown = h.oldLines.slice(0, MAX_OLD_LINES_SHOWN);
    md.appendMarkdown(`\n\n**Was** (${h.oldLines.length} line${h.oldLines.length === 1 ? '' : 's'}${h.newLines.length === 0 ? ', removed' : ''}):`);
    md.appendCodeblock(shown.join('\n') + (h.oldLines.length > shown.length ? `\n… ${h.oldLines.length - shown.length} more` : ''), languageId);
  }
  return md;
}

// The bar under each change, closed by default to an icon in the left gutter; clicking it opens the bar.
// "auto" shows it only in the plain editor (the review diff has the Accept / Reject links above each change).
function showBar() {
  const v = config().get('inlineBar', 'always');
  if (v === true || v === 'always') return true;
  if (v === false || v === 'never') return false;
  return !reviewMode();
}

// Only a stand-in when neither the Undo / Keep links nor the gutter bar is shown: otherwise it repeats them
// and sits on top of the language's own hover (types, docs, errors).
function provideHover(doc, pos) {
  if (doc.uri.scheme !== 'file') return undefined;
  if (config().get('codeLens', true) || showBar()) return undefined;
  const entry = files.get(doc.uri.fsPath);
  const i = entry ? D.hunkAtLine(entry.hunks, pos.line) : -1;
  if (i < 0) return undefined;
  const h = entry.hunks[i];
  // An empty range at the pointer: VS Code paints the hover's range with the theme's hover highlight, which
  // in most dark themes is opaque and would hide the change's green while the Undo / Keep links are shown.
  return new vscode.Hover(actionMarkdown(doc.uri.fsPath, h, !inReviewDiffFor(doc.uri.fsPath), doc.languageId), new vscode.Range(pos, pos));
}

function inReviewDiffFor(fsPath) {
  const ed = vscode.window.activeTextEditor;
  return !!(ed && ed.document.uri.fsPath === fsPath && inReviewDiff(ed));
}

function hunkRange(doc, h) {
  const last = Math.max(doc.lineCount - 1, 0);
  const start = Math.min(h.newStart, last);
  const end = Math.min(h.newStart + Math.max(h.newLines.length, 1) - 1, last);
  return new vscode.Range(start, 0, end, doc.lineAt(end).range.end.character);
}

function renderEditor(editor) {
  const fsPath = editor.document.uri.scheme === 'file' ? editor.document.uri.fsPath : null;
  const entry = fsPath && files.get(fsPath);
  const plain = !!entry && plainEditor(editor);
  // Our review diff colours the lines itself, but forceInlineDiff turns off its wide strip by the scrollbar:
  // there, only the marks in the scrollbar, no colour on the lines (that would be a second coat of green).
  const review = !!entry && !plain && inReviewDiff(editor);
  const added = [], removed = [];
  if (plain || review) {
    const doc = editor.document;
    for (const h of entry.hunks) {
      const range = hunkRange(doc, h);
      if (h.newLines.length > 0) added.push({ range });
      if (h.oldLines.length > 0) removed.push({ range: new vscode.Range(range.start.line, 0, range.start.line, 0) });
    }
  }
  // Any other view (someone else's diff, a multi-file diff) colours old (red) and new (green) itself.
  editor.setDecorations(addedDeco, plain ? added : []);
  editor.setDecorations(removedDeco, plain ? removed : []);
  editor.setDecorations(addedMark, review ? added : []);
  editor.setDecorations(removedMark, review ? removed : []);
}

// A change that only removes lines, in the review diff. VS Code draws the removed (red) lines above the line
// after them and every CodeLens below that block, so its Accept / Reject links sit under the red lines. Its
// bar is anchored under the line above the removal, which VS Code draws on top of them; like every bar it
// starts closed. Opened there, it leaves out the old lines, which the red lines right below already show.
function barOnTop(fsPath, h) {
  return h.newLines.length === 0 && h.newStart > 0 && showBar() && reviewMode() && !plainOptOut.has(fsPath);
}

function renderThreads(fsPath) {
  const entry = files.get(fsPath);
  const doc = openDoc(fsPath);
  const show = !!(entry && doc && showBar());
  const signature = show ? `${doc.version}|${reviewMode()}|${plainOptOut.has(fsPath)}|${entry.hunks.map(key).join(',')}` : '';
  const old = threadsByFile.get(fsPath);
  if (old && old.signature === signature) return; // nothing moved: keep the bars as they are
  for (const t of (old && old.list) || []) t.dispose();
  threadsByFile.delete(fsPath);
  if (!show) return;
  const list = [];
  entry.hunks.slice(0, MAX_THREADS_PER_FILE).forEach((h, i) => {
    const comment = {
      body: actionMarkdown(fsPath, h, !barOnTop(fsPath, h), doc.languageId), // on top, the red lines right below show the old text
      mode: vscode.CommentMode.Preview,
      author: { name: 'Keep or Undo' },
    };
    // A removal has no lines of its own: its bar goes under the line above it, where the lines were.
    const line = h.newLines.length === 0 && h.newStart > 0 ? Math.min(h.newStart - 1, doc.lineCount - 1) : hunkRange(doc, h).end.line;
    const anchor = new vscode.Range(line, 0, line, 0);
    const t = controller.createCommentThread(doc.uri, anchor, [comment]);
    t.canReply = false;
    t.contextValue = 'claudeChange';
    t.label = `Change ${i + 1}/${entry.hunks.length}`;
    t.collapsibleState = config().get('expandBar', false)
      ? vscode.CommentThreadCollapsibleState.Expanded
      : vscode.CommentThreadCollapsibleState.Collapsed;
    threadTarget.set(t, { fsPath, key: key(h) });
    list.push(t);
  });
  threadsByFile.set(fsPath, { signature, list });
}

function renderStatus() {
  let changes = 0;
  for (const e of files.values()) changes += e.hunks.length;
  // The Agent Change tab shows how many files wait for review. A badge never opens or focuses the panel.
  if (filesPanel) filesPanel.setBadge(files.size ? { value: files.size, tooltip: `${files.size} file${files.size === 1 ? '' : 's'} with changes to review` } : undefined);
  if (filesPanel) later('filesPanel', () => filesPanel.post(), 50);
  if (changes === 0) { statusItem.hide(); return; }
  statusItem.text = `$(diff) Review: ${changes} change${changes === 1 ? '' : 's'} in ${files.size} file${files.size === 1 ? '' : 's'}`;
  statusItem.tooltip = 'Keep or Undo: keep or undo each pending change';
  statusItem.show();
}

function updateContext() {
  const p = activePath();
  vscode.commands.executeCommand('setContext', 'agentReview.hasHunks', !!(p && files.has(p)));
  // The ‹ › file arrows also stay on a review whose changes are all decided (it stays open until you look
  // elsewhere), so you can go on to the next file from there.
  const ed = vscode.window.activeTextEditor;
  const onReview = !!(p && (files.has(p) || (ed && inReviewDiff(ed))));
  const shown = onReview ? shownOrder() : [];
  vscode.commands.executeCommand('setContext', 'agentReview.canGoFile', onReview && shown.length > (shown.includes(p) ? 1 : 0));
  // Cmd+Z / Cmd+Shift+Z go through editorUndo / editorRedo in a file Claude changed or with decisions to undo.
  const tracked = !!(p && (recorded.has(p) || reloads.has(p) || stepFor(undoStack, p) || stepFor(redoStack, p)));
  vscode.commands.executeCommand('setContext', 'agentReview.tracked', tracked);
  updateCursor();
}

// Which change the cursor is in (or the next one below it): drives the keys and the navigator.
function cursorChange() {
  const ed = vscode.window.activeTextEditor;
  const entry = ed && ed.document.uri.scheme === 'file' && files.get(ed.document.uri.fsPath);
  if (!entry) return null;
  const line = ed.selection.active.line;
  const inside = D.hunkAtLine(entry.hunks, line);
  const index = inside >= 0 ? inside : Math.max(0, entry.hunks.findIndex((h) => h.newStart > line));
  return { entry, index, inside: inside >= 0 };
}

function updateCursor() {
  const at = cursorChange();
  vscode.commands.executeCommand('setContext', 'agentReview.cursorInChange', !!(at && at.inside));
  if (!nav) return;
  if (!at) { for (const item of Object.values(nav)) item.hide(); return; }
  const n = at.entry.hunks.length;
  const KEYS = keyLabels();
  // Where you are, like the counts in Cursor's bar: "Change 1 of 3 · File 1 of 2". The buttons themselves are
  // in the editor's title bar; the status bar only stands in for them when the Undo / Keep links are off.
  const order = shownOrder();
  const fileAt = order.indexOf(activePath()) + 1;
  nav.pos.text = `Change ${at.index + 1} of ${n}` + (order.length > 1 && fileAt ? ` · File ${fileAt} of ${order.length}` : '');
  if (config().get('codeLens', true)) {
    for (const [name, item] of Object.entries(nav)) { if (name === 'pos') item.show(); else item.hide(); }
    return;
  }
  nav.rejectFile.text = `Undo File ${KEYS.rejectFile}`;
  nav.acceptFile.text = `$(check-all) Keep File ${KEYS.acceptFile}`;
  for (const item of Object.values(nav)) item.show();
}

// After a decision, put the cursor on the next change (the one now at or below `line`).
function revealNext(fsPath, line) {
  if (!config().get('autoAdvance', true)) return;
  const ed = vscode.window.activeTextEditor;
  const entry = files.get(fsPath);
  if (!ed || ed.document.uri.fsPath !== fsPath || !entry || !entry.hunks.length) return;
  const next = entry.hunks.find((h) => h.newStart >= line) || entry.hunks[entry.hunks.length - 1];
  const pos = new vscode.Position(Math.min(next.newStart, ed.document.lineCount - 1), 0);
  ed.selection = new vscode.Selection(pos, pos);
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  updateCursor();
}

function renderAll() {
  for (const ed of vscode.window.visibleTextEditors) renderEditor(ed);
  const shown = new Set(vscode.window.visibleTextEditors.map((e) => e.document.uri.fsPath));
  for (const p of new Set([...threadsByFile.keys(), ...files.keys()])) {
    if (shown.has(p) || threadsByFile.has(p)) renderThreads(p);
  }
  renderStatus();
  updateContext();
  codeLensEmitter.fire();
  syncTabsSoon();
}

function refreshFileAndRender(fsPath) {
  refresh(fsPath);
  for (const ed of vscode.window.visibleTextEditors) if (ed.document.uri.fsPath === fsPath) renderEditor(ed);
  renderThreads(fsPath);
  renderStatus();
  updateContext();
  codeLensEmitter.fire();
  syncTabsSoon();
}

// ---------- the review diff (old lines red above, new lines green below) ----------

// The review diff's left side: the baseline while the file has changes to review. With nothing left (all
// kept or undone), the file as it is now: the review stays open until you look elsewhere, and what you type
// there meanwhile is yours, not a change to review, so it must not show as green lines without links.
function baseText(fsPath, rec) {
  if (rec && files.has(fsPath)) return rec.text;
  const now = currentText(fsPath);
  return now ?? (rec ? rec.text : '');
}

// The file's own URI under the baseline scheme: on Windows its path is /c:/…, not the fsPath c:\….
function baseUri(fsPath) {
  return vscode.Uri.file(fsPath).with({ scheme: BASE_SCHEME });
}

function isReviewTab(tab, fsPath) {
  const input = tab && tab.input;
  return input instanceof vscode.TabInputTextDiff && input.original.scheme === BASE_SCHEME
    && (fsPath === undefined || input.modified.fsPath === fsPath);
}

// VS Code gives an editor a viewColumn only when it is a tab by itself: both sides of a diff have none
// (MainThreadTextEditor.matches compares the tab's control, which for a diff is the diff widget). So the file's
// editor is in its review when it has no column and a review of it is in front in some group.
function inReviewDiff(editor) {
  if (editor.viewColumn !== undefined || editor.document.uri.scheme !== 'file') return false;
  const p = editor.document.uri.fsPath;
  return vscode.window.tabGroups.all.some((g) => isReviewTab(g.activeTab, p));
}

// Our green and red go only on a file's own editor: the active tab of its group, opened as plain text. Every
// other view of the file colours lines itself, against its own baseline, so ours on top would be a second
// layer that doesn't line up: our review, Source Control's or Claude Code's diff, a multi-file diff (its
// editors belong to no tab), the merge editor, the Timeline.
function plainEditor(editor) {
  if (editor.viewColumn === undefined) return false; // not in a tab: inside a multi-file diff, a notebook, a chat
  const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === editor.viewColumn);
  const input = group && group.activeTab && group.activeTab.input;
  return input instanceof vscode.TabInputText && !!input.uri && input.uri.toString() === editor.document.uri.toString();
}

function reviewMode() {
  return config().get('openAs', 'inlineDiff') === 'inlineDiff';
}

// VS Code has one setting for every diff editor: inline (one column) or side by side, and whether
// it shows CodeLens (the Accept / Reject links above each change). Both are global; turn forceInlineDiff
// off to keep your own diff layout.
// Cursor's look: one flat green for new lines, one flat red for old ones (no darker word highlights), and
// Undo / Keep links bright enough to find. VS Code takes these colours only from the user's
// workbench.colorCustomizations, so they are written there under the current theme's name ("[Dark Modern]")
// and only where the user has not set a colour of their own. Turning cursorColors off removes exactly ours.
const CURSOR_COLORS = {
  dark: {
    'diffEditor.insertedLineBackground': '#3fb9503d',
    'diffEditor.insertedTextBackground': '#00000000',
    'diffEditor.removedLineBackground': '#f8514929',
    'diffEditor.removedTextBackground': '#00000000',
    'editorCodeLens.foreground': '#d4d4d4',
  },
  light: {
    'diffEditor.insertedLineBackground': '#2da44e33',
    'diffEditor.insertedTextBackground': '#00000000',
    'diffEditor.removedLineBackground': '#cf222e1f',
    'diffEditor.removedTextBackground': '#00000000',
    'editorCodeLens.foreground': '#3b3b3b',
  },
};
const OUR_COLOR_VALUES = new Set([...Object.values(CURSOR_COLORS.dark), ...Object.values(CURSOR_COLORS.light)]);

function isOurs(key, value) {
  return typeof value === 'string' && OUR_COLOR_VALUES.has(value)
    && (CURSOR_COLORS.dark[key] === value || CURSOR_COLORS.light[key] === value);
}

// The colour customizations with ours added (on) or taken out (off); null when nothing changes.
function withCursorColors(current, themeName, light, on) {
  const all = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  let changed = false;
  if (on) {
    if (!themeName) return null;
    const scope = `[${themeName}]`;
    const block = all[scope] && typeof all[scope] === 'object' ? { ...all[scope] } : {};
    for (const [key, value] of Object.entries(light ? CURSOR_COLORS.light : CURSOR_COLORS.dark)) {
      const mine = block[key] !== undefined && !isOurs(key, block[key]);
      if (mine || all[key] !== undefined || block[key] === value) continue; // the user's own colour wins
      block[key] = value;
      changed = true;
    }
    if (changed) all[scope] = block;
  } else {
    for (const [scope, block] of Object.entries(all)) {
      if (!/^\[.*\]$/.test(scope) || !block || typeof block !== 'object') continue;
      const kept = Object.fromEntries(Object.entries(block).filter(([k, v]) => !isOurs(k, v)));
      if (Object.keys(kept).length === Object.keys(block).length) continue;
      changed = true;
      if (Object.keys(kept).length) all[scope] = kept; else delete all[scope];
    }
  }
  return changed ? all : null;
}

async function ensureCursorColors() {
  const on = config().get('cursorColors', true);
  const workbench = vscode.workspace.getConfiguration('workbench');
  const kind = vscode.window.activeColorTheme && vscode.window.activeColorTheme.kind;
  const light = kind === 1 || kind === 4; // Light, HighContrastLight
  const next = withCursorColors(workbench.get('colorCustomizations'), workbench.get('colorTheme'), light, on);
  if (!next) return;
  try { await workbench.update('colorCustomizations', next, vscode.ConfigurationTarget.Global); } catch { /* keep going */ }
}

// A setting that cannot be written (unknown to this VS Code version, a read-only settings file) must never
// keep the review from opening.
async function ensureDiffSettings() {
  await ensureCursorColors();
  if (!config().get('forceInlineDiff', true)) return;
  const diff = vscode.workspace.getConfiguration('diffEditor');
  const want = async (key, value) => {
    if (diff.get(key) === value) return;
    try { await diff.update(key, value, vscode.ConfigurationTarget.Global); } catch { /* keep going */ }
  };
  await want('renderSideBySide', false);
  if (config().get('codeLens', true)) await want('codeLens', true);
  // Two options VS Code's diff editor reads but does not list as settings (this extension registers them so
  // they can be written): one column of line numbers instead of old and new side by side, and no wide
  // change strip next to the scrollbar. Cursor shows neither.
  await want('hideOriginalLineNumbers', true);
  await want('renderOverviewRuler', false);
  // VS Code's own revert arrow left of each change: it takes a strip of the gutter (so the text shifts right
  // when the review opens) and duplicates Undo.
  await want('renderGutterMenu', false);
  // Same gap between line numbers and code as in the plain editor. VS Code turns folding off in diff editors,
  // and with it the 16px column for the fold arrows, so the review's code sat closer to the numbers than the
  // plain editor's and the text jumped sideways when the review opened.
  await want('lineDecorationsWidth', diffDecorationsWidth());
}

// The plain editor's decorations column (VS Code's layout: lineDecorationsWidth, plus 16px when folding
// arrows are shown), as the diff editor's lineDecorationsWidth.
function diffDecorationsWidth() {
  const editor = vscode.workspace.getConfiguration('editor');
  const own = editor.get('lineDecorationsWidth', 10);
  const base = typeof own === 'number' && Number.isFinite(own) && own >= 0 ? own : 10;
  const folding = editor.get('folding', true) !== false && editor.get('showFoldingControls', 'mouseover') !== 'never';
  return base + (folding ? 16 : 0);
}

// `selection`: where to put the cursor (and scroll to) instead of the diff's first change.
async function openReview(fsPath, { viewColumn, preserveFocus, selection } = {}) {
  await ensureDiffSettings();
  await vscode.commands.executeCommand('vscode.diff', baseUri(fsPath), vscode.Uri.file(fsPath),
    `${path.basename(fsPath)} — Changes to review`, { preview: false, viewColumn, preserveFocus: !!preserveFocus, ...(selection ? { selection } : {}) });
}

// A plain editor about to be swapped for its review: keep where it was opened at (a search result, Go to
// Definition, a link with a line), else the review would jump to its first change. Opened at the top (the
// Explorer), the review starts at the first change as usual.
const MAX_TAB_WAITS = 5;
const tabWaits = new Map();
function openedAt(column, fsPath) {
  const ed = vscode.window.visibleTextEditors.find((e) => e.viewColumn === column
    && e.document.uri.scheme === 'file' && e.document.uri.fsPath === fsPath);
  if (!ed) return { ready: false };
  const sel = ed.selection;
  const top = !sel || (sel.isEmpty && sel.active.line === 0 && sel.active.character === 0);
  return { ready: true, selection: top ? undefined : new vscode.Range(sel.start, sel.end) };
}

function isDirtyFile(fsPath) {
  const doc = openDoc(fsPath);
  return !!(doc && doc.isDirty);
}

// Show a file with changes as the review diff in place of its plain editor tab, and a file whose
// changes are all decided as the plain editor again. A tab whose document has unsaved changes is left
// alone: closing it would make VS Code ask to save, and every later sync would ask again.
// Run syncTabs soon. A file with changes showing as a plain editor (opened from the Explorer, Quick Open, a
// link…) is swapped for its review at once: every millisecond it shows as a plain editor is a visible jump.
// Opening a file fires several events in a row (active editor, tabs, document): a later one must never push
// back a sync an earlier one already set to run sooner.
let tabsDue = Infinity;
function syncTabsSoon(ms = 200) {
  if (plainTabWaiting()) ms = 0;
  const due = Date.now() + ms;
  if (timers.has('tabs') && tabsDue <= due) return;
  tabsDue = due;
  later('tabs', () => { tabsDue = Infinity; syncTabs(); }, ms);
}

function plainTabWaiting() {
  if (!reviewMode()) return false;
  return vscode.window.tabGroups.all.some((g) => {
    const t = g.activeTab;
    if (!t || !(t.input instanceof vscode.TabInputText) || t.input.uri.scheme !== 'file') return false;
    const p = t.input.uri.fsPath;
    return files.has(p) && !plainOptOut.has(p) && !isDirtyFile(p);
  });
}

async function syncTabs() {
  // A tab that opens while a sync is running (Claude Code opening the file it just edited, say) would
  // otherwise stay a plain editor until the next tab change.
  if (syncingTabs) { syncAgain = true; return; }
  syncingTabs = true;
  syncAgain = false;
  try {
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of [...group.tabs]) {
        if (!isReviewTab(tab) || files.has(tab.input.modified.fsPath)) continue;
        const p = tab.input.modified.fsPath;
        // Swapping the tab in front makes everything jump (tab, gutter, scroll position) right after you
        // pressed Keep or Undo. With nothing left to review the diff shows the file as it is, so it stays
        // until you look elsewhere, and is then swapped for the plain editor out of sight.
        if (tab.isActive) continue;
        if (isDirtyFile(p)) continue; // closing would ask to save; swap it once it is saved
        await vscode.window.tabGroups.close(tab, true);
        if (fs.existsSync(p)) {
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(p),
            { viewColumn: group.viewColumn, preview: false, preserveFocus: true, background: true });
        }
      }
    }
    if (!reviewMode()) return;
    for (const group of vscode.window.tabGroups.all) {
      const tab = group.activeTab;
      if (!tab || !(tab.input instanceof vscode.TabInputText) || tab.input.uri.scheme !== 'file') continue;
      const p = tab.input.uri.fsPath;
      if (!files.has(p) || plainOptOut.has(p) || isDirtyFile(p)) continue;
      const column = group.viewColumn;
      // The tab can show up before its editor (and the line it was opened at) does: wait for it. Its showing
      // up runs this again at once (onDidChangeVisibleTextEditors); the timer is only in case it never does.
      const at = openedAt(column, p);
      if (!at.ready && (tabWaits.get(p) || 0) < MAX_TAB_WAITS) { tabWaits.set(p, (tabWaits.get(p) || 0) + 1); later('tabWait', syncTabs, 60); continue; }
      tabWaits.delete(p);
      await openReview(p, { viewColumn: column, preserveFocus: !group.isActive, selection: at.selection });
      await closeTabIn(column, (tb) => tb.input instanceof vscode.TabInputText && tb.input.uri.fsPath === p);
    }
  } finally {
    syncingTabs = false;
    if (syncAgain) syncTabsSoon(50);
  }
}

async function openPlain(arg) {
  const t = threadOf(arg);
  const fsPath = (t && t.fsPath) || (arg && arg.fsPath) || activePath();
  if (!fsPath) return;
  plainOptOut.add(fsPath);
  const column = vscode.window.tabGroups.activeTabGroup.viewColumn;
  // Close the review first: while it is open, showing the file only brings that diff to the front, and
  // closing the review afterwards left no tab for the file at all.
  await closeTabIn(column, (tab) => isReviewTab(tab, fsPath));
  await vscode.window.showTextDocument(vscode.Uri.file(fsPath), { viewColumn: column, preview: false });
}

// ---------- targets ----------

// The bar a button was pressed on: the thread object itself, or one with the same file and line.
function threadOf(arg) {
  if (!arg) return null;
  if (threadTarget.has(arg)) return threadTarget.get(arg);
  if (!arg.uri || !arg.range) return null;
  const shown = threadsByFile.get(arg.uri.fsPath);
  const t = shown && shown.list.find((x) => x.range.start.line === arg.range.start.line);
  return t ? threadTarget.get(t) : null;
}

// A change from a bar (CommentThread), a lens ({ fsPath, key }), or the cursor in the active editor.
function resolveTarget(arg) {
  const from = threadOf(arg) || (arg && arg.fsPath && arg.key ? arg : null);
  if (from) {
    refresh(from.fsPath);
    const entry = files.get(from.fsPath);
    const hunk = entry && entry.hunks.find((h) => key(h) === from.key);
    if (!hunk) { vscode.window.setStatusBarMessage('Keep or Undo: that change was edited meanwhile. Try again.', 3000); return null; }
    return { fsPath: from.fsPath, entry, hunk };
  }
  const fsPath = activePath();
  if (!fsPath) return null;
  refresh(fsPath);
  const entry = files.get(fsPath);
  if (!entry) return null;
  const i = D.hunkAtLine(entry.hunks, vscode.window.activeTextEditor.selection.active.line);
  if (i < 0) { vscode.window.setStatusBarMessage('Keep or Undo: no change at the cursor.', 3000); return null; }
  return { fsPath, entry, hunk: entry.hunks[i] };
}

function activePath() {
  const ed = vscode.window.activeTextEditor;
  return ed && ed.document.uri.scheme === 'file' ? ed.document.uri.fsPath : null;
}

// Put `target` in the file (null: delete it). An open or existing file is changed through its document,
// so Cmd+Z in the editor can take the change back.
async function setFileText(fsPath, target) {
  if (!inScope(fsPath)) {
    vscode.window.showWarningMessage(`Keep or Undo: refused to write ${fsPath}, which is outside this window's workspace and wasn't changed by an agent working in it.`);
    return false;
  }
  writing.set(fsPath, (writing.get(fsPath) || 0) + 1);
  try {
    if (target === null) {
      try { await vscode.workspace.fs.delete(vscode.Uri.file(fsPath)); } catch { /* already gone */ }
      return true;
    }
    const open = openDoc(fsPath);
    if (!fs.existsSync(fsPath) && !(open && open.isDirty)) {
      fs.mkdirSync(path.dirname(fsPath), { recursive: true });
      fs.writeFileSync(fsPath, target);
      return true;
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fsPath));
    if (doc.getText() === target) return true;
    const r = D.minimalReplace(doc.getText(), target);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(r.start), doc.positionAt(r.end)), r.insert);
    if (!(await vscode.workspace.applyEdit(edit))) return false;
    return doc.save();
  } finally {
    noteState(fsPath); // this extension's own write: never mistaken for a rewind
    const left = writing.get(fsPath) - 1;
    if (left > 0) writing.set(fsPath, left); else writing.delete(fsPath);
  }
}

// ---------- undo / redo ----------
// Cmd+Z / Cmd+Shift+Z in a file under review walk back and forth through one history, newest first: the
// user's typing and their Accept / Reject decisions. Undoing a decision brings its change back, with its
// Accept / Reject. Claude's edit itself is never undone.

function snapshot(fsPath) {
  const rec = store.read(fsPath);
  if (rec) { delete rec.history; delete rec.texts; }
  return { rec, text: currentText(fsPath) };
}

// ---------- telling the agent (agentReview.tellAgent) ----------

// What one decision on one file means for the agent that made the change, or null (nothing to tell, or no
// agent session to tell: a manual snapshot). Keep: the lines kept. Undo: the agent's lines and what is
// there now, at their line in the file as it now is.
function decisionOf(it, acceptLike) {
  const rec = it.recBefore;
  const sessions = store.sessionsOf(rec);
  if (!rec || !sessions.length) return null;
  if (acceptLike) {
    const after = it.recAfter ? it.recAfter.text : null;
    if (after === null || after === rec.text) return null;
    const hs = D.hunksOf(rec.text, after);
    return hs.length ? { path: it.fsPath, action: 'kept', sessions, hunks: hs.map((h) => ({ line: h.newStart + 1 })) } : null;
  }
  if (it.textAfter === null && !rec.existed) return { path: it.fsPath, action: 'undid', sessions, deleted: true, hunks: [] };
  const hs = D.hunksOf(it.textBefore ?? '', it.textAfter ?? '');
  return hs.length ? { path: it.fsPath, action: 'undid', sessions,
    hunks: hs.map((h) => ({ line: h.newStart + 1, theirs: h.oldLines, now: h.newLines })) } : null;
}

// Note a step's decisions for the agents that made the changes; [{ id, entry }].
function journal(step) {
  if (!config().get('tellAgent', true)) return [];
  const out = [];
  for (const it of step.items) {
    try {
      const entry = decisionOf(it, step.acceptLike);
      if (entry) out.push({ id: decisions.add(entry), entry });
    } catch { /* the review itself must not depend on this */ }
  }
  return out;
}

// A decision taken back (Ctrl+Z): forgotten if the agent wasn't told yet; if it was, and it was an Undo,
// the agent hears that its change is back.
function unjournal(step) {
  for (const j of step.journal || []) {
    try {
      if (!decisions.drop(j.id) && j.entry.action === 'undid') decisions.add({ ...j.entry, action: 'restored' });
    } catch { /* see journal() */ }
  }
}

function rejournal(step) {
  for (const j of step.journal || []) {
    try { j.id = decisions.add(j.entry); } catch { /* see journal() */ }
  }
}

// Run one Accept / Reject on `paths` and record it for undo.
async function act(label, paths, fn, acceptLike) {
  const before = paths.map((p) => ({ fsPath: p, ...snapshot(p) }));
  const ok = await fn();
  if (ok === false) vscode.window.showWarningMessage(`Keep or Undo: ${label} could not be completed.`);
  for (const p of paths) settle(p);
  const items = before.map((b) => {
    const a = snapshot(b.fsPath);
    return { fsPath: b.fsPath, recBefore: b.rec, textBefore: b.text, recAfter: a.rec, textAfter: a.text };
  });
  const step = { label, acceptLike, items };
  step.journal = journal(step);
  undoStack.push(step);
  if (undoStack.length > 100) undoStack.shift();
  // A new decision drops what could be redone in its files.
  for (let i = redoStack.length - 1; i >= 0; i--) {
    if (redoStack[i].items.some((it) => paths.includes(it.fsPath))) redoStack.splice(i, 1);
  }
  for (const p of paths) refreshFileAndRender(p);
  renderStatus();
}

// The newest step in `stack` that touched `fsPath`, with its index and the item for that file.
function stepFor(stack, fsPath) {
  for (let i = stack.length - 1; i >= 0; i--) {
    const item = stack[i].items.find((it) => it.fsPath === fsPath);
    if (item) return { step: stack[i], index: i, item };
  }
  return null;
}

// Put `text` in the file. In the editor in front this goes through its own undo / redo (`how`), so its
// history stays in step (a Reject is an edit there); if that changed something else, it is put back and
// the text is written instead.
async function putText(fsPath, text, how) {
  if (currentText(fsPath) === text) return;
  const ed = vscode.window.activeTextEditor;
  if (text !== null && ed && ed.document.uri.scheme === 'file' && ed.document.uri.fsPath === fsPath) {
    await vscode.commands.executeCommand(how);
    if (currentText(fsPath) === text) {
      // The editor's undo / redo leaves the document unsaved (the file on disk still has the other text).
      // Save it, or swapping its tab for the review diff asks "Save changes?" (fork fix).
      if (ed.document.isDirty) await ed.document.save();
      return;
    }
    await vscode.commands.executeCommand(how === 'undo' ? 'redo' : 'undo');
  }
  await setFileText(fsPath, text);
}

// Take a step back (side 'Before') or do it again ('After'), when every file is still on the other side.
async function applyStep(step, side) {
  const from = side === 'Before' ? 'textAfter' : 'textBefore';
  for (const it of step.items) {
    const now = currentText(it.fsPath);
    if (now !== it[from] && now !== it[`text${side}`]) {
      vscode.window.showWarningMessage(`Keep or Undo: ${path.basename(it.fsPath)} has changed since "${step.label}", so it can't be ${side === 'Before' ? 'undone' : 'redone'}.`);
      return false;
    }
  }
  for (const it of step.items) {
    // A step never deletes a record: one recorded without a record is stale, and the file may have one now.
    const rec = it[`rec${side}`];
    if (rec) store.write(rec);
    guarding.add(it.fsPath);
    try {
      await putText(it.fsPath, it[`text${side}`], side === 'Before' ? 'undo' : 'redo');
      noteState(it.fsPath);
    } finally {
      guarding.delete(it.fsPath);
    }
    refreshFileAndRender(it.fsPath);
  }
  if (side === 'Before') unjournal(step); else rejournal(step); // what the agent will hear follows suit
  renderStatus();
  return true;
}

function queue(fn) {
  undoChain = undoChain.then(fn).catch(() => {});
  return undoChain;
}

// The extension's own Undo / Redo (⌃⌘Z / ⌃⌘⇧Z, command palette): the newest decision in any file.
async function undo() {
  const step = undoStack[undoStack.length - 1];
  if (!step) { vscode.window.setStatusBarMessage('Keep or Undo: nothing to undo.', 3000); return; }
  if (await applyStep(step, 'Before')) {
    undoStack.splice(undoStack.indexOf(step), 1);
    redoStack.push(step);
    vscode.window.setStatusBarMessage(`Keep or Undo: took back "${step.label}".`, 3000);
  }
}

async function redo() {
  const step = redoStack[redoStack.length - 1];
  if (!step) { vscode.window.setStatusBarMessage('Keep or Undo: nothing to redo.', 3000); return; }
  if (await applyStep(step, 'After')) {
    redoStack.splice(redoStack.indexOf(step), 1);
    undoStack.push(step);
    vscode.window.setStatusBarMessage(`Keep or Undo: redid "${step.label}".`, 3000);
  }
}

// ---------- Cmd+Z never takes back Claude's edit ----------

function digest(text) {
  return `${text.length}:${crypto.createHash('sha1').update(text).digest('hex')}`;
}

const matches = (text, d) => d.startsWith(`${text.length}:`) && digest(text) === d;

// A reload from disk leaves the document holding the file's text. Typing into a clean document doesn't
// (it isn't saved yet), though the dirty flag can still read false for that first keystroke.
function isReload(doc) {
  try { return fs.readFileSync(doc.uri.fsPath, 'utf8').replace(/^\uFEFF/, '') === doc.getText(); } catch { return false; }
}

// Claude's edit reached the open file as a reload from disk (no typing, no undo, document clean). Without
// an open review yet it is kept for a minute, in case the record follows (a Bash command's change).
function noteReload(fsPath, doc) {
  if (!isReload(doc)) return;
  const rec = store.read(fsPath);
  const after = digest(doc.getText());
  if (!rec || rec.resolved) {
    early.set(fsPath, [...(early.get(fsPath) || []), { after, at: Date.now() }].slice(-5));
    return;
  }
  addReload(fsPath, digest(lastText.get(fsPath) ?? rec.text), after);
}

function addReload(fsPath, before, after) {
  const list = reloads.get(fsPath) || [];
  list.push({ before, after });
  if (list.length > 50) list.shift();
  reloads.set(fsPath, list);
  recorded.add(fsPath);
  updateContext();
}

// An undo from `before` to `after` that takes back one of Claude's edits.
function undoesClaude(fsPath, before, after) {
  return (reloads.get(fsPath) || []).some((r) => matches(before, r.after) && matches(after, r.before));
}

// Put Claude's edit back: redo it in the editor it was undone in, or else write it.
async function keepClaudeEdit(doc, text) {
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document === doc) await vscode.commands.executeCommand('redo');
  if (doc.getText() !== text) await setFileText(doc.uri.fsPath, text);
  else if (doc.isDirty && isReload(doc)) await doc.save(); // matches the file again: just mark it saved
  vscode.window.setStatusBarMessage('Keep or Undo: agent changes stay until you Keep or Undo them.', 4000);
}

// Cmd+Z in a file under review: the newest thing in it is undone. That is a decision (Accept / Reject)
// when nothing was typed since it, which brings the change back for review; otherwise the editor's own
// undo, where an undo taking back Claude's edit is put straight back. One press at a time, so a held
// key can't get past it.
function editorUndo() {
  return queue(async () => {
    const doc = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
    if (!doc || doc.uri.scheme !== 'file') { await vscode.commands.executeCommand('undo'); return; }
    const p = doc.uri.fsPath;
    const s = stepFor(undoStack, p);
    if (s && currentText(p) === s.item.textAfter) {
      if (await applyStep(s.step, 'Before')) {
        undoStack.splice(s.index, 1);
        redoStack.push(s.step);
        vscode.window.setStatusBarMessage(`Keep or Undo: took back "${s.step.label}".`, 3000);
      }
      return;
    }
    const before = doc.getText();
    guarding.add(p);
    try {
      await vscode.commands.executeCommand('undo');
      if (undoesClaude(p, before, doc.getText())) await keepClaudeEdit(doc, before);
    } finally {
      guarding.delete(p);
      afterChange(p);
    }
  });
}

// Cmd+Shift+Z in a file under review: the newest undone decision is made again when the file is as that
// undo left it; otherwise the editor's own redo.
function editorRedo() {
  return queue(async () => {
    const doc = vscode.window.activeTextEditor && vscode.window.activeTextEditor.document;
    if (!doc || doc.uri.scheme !== 'file') { await vscode.commands.executeCommand('redo'); return; }
    const p = doc.uri.fsPath;
    const s = stepFor(redoStack, p);
    if (s && currentText(p) === s.item.textBefore) {
      if (await applyStep(s.step, 'After')) {
        redoStack.splice(s.index, 1);
        undoStack.push(s.step);
        vscode.window.setStatusBarMessage(`Keep or Undo: redid "${s.step.label}".`, 3000);
      }
      return;
    }
    await vscode.commands.executeCommand('redo');
    afterChange(p);
  });
}

// Look at the file once a change has settled. If Claude's edit had landed and now nothing differs, the
// file was put back (by Claude or the user), so its review is finished. Nothing differing before that
// may just mean the hook ran and Claude's edit hasn't landed yet. Not while an undo is being checked:
// its middle state is not real.
function afterChange(p) {
  if (guarding.has(p) || !(files.has(p) || recorded.has(p))) return;
  later(p, () => {
    refresh(p);
    if (!files.has(p) && landed.has(p)) settle(p);
    refreshFileAndRender(p);
  });
}

// ---------- commands ----------

async function acceptChange(arg) {
  const t = resolveTarget(arg);
  if (!t) return;
  await act('Keep change', [t.fsPath], () => store.update(t.fsPath, D.acceptHunk(t.entry.rec.text, t.hunk)), true);
  revealNext(t.fsPath, t.hunk.newStart);
}

async function rejectChange(arg) {
  const t = resolveTarget(arg);
  if (!t) return;
  await act('Undo change', [t.fsPath], () => setFileText(t.fsPath, D.rejectHunk(t.entry.text ?? '', t.hunk)), false);
  revealNext(t.fsPath, t.hunk.newStart);
}

async function acceptFile(arg) {
  const fsPath = (arg && arg.fsPath) || activePath();
  if (!fsPath || !store.read(fsPath)) return;
  await act('Keep all in file', [fsPath], () => store.resolve(fsPath, currentText(fsPath)), true);
}

async function rejectFile(arg) {
  const fsPath = (arg && arg.fsPath) || activePath();
  const rec = fsPath && store.read(fsPath);
  if (!rec) return;
  if (!rec.existed) {
    const pick = await vscode.window.showWarningMessage(`This review created ${path.basename(fsPath)}. Delete it?`, { modal: true }, 'Delete');
    if (pick !== 'Delete') return;
  }
  await act('Undo all in file', [fsPath], () => setFileText(fsPath, rec.existed ? rec.text : null), false);
}

async function acceptAll() {
  const paths = shownOrder();
  if (!paths.length) return;
  await act('Keep all files', paths, () => { for (const p of paths) store.resolve(p, currentText(p)); }, true);
}

async function rejectAll() {
  const paths = shownOrder();
  if (!paths.length) return;
  const outside = paths.filter((p) => !inWorkspace(p)).map((p) => tilde(p));
  const hidden = files.size - paths.length;
  const detail = [
    outside.length ? `Including ${outside.length === 1 ? 'this file' : 'these files'} outside the workspace:\n${outside.join('\n')}` : '',
    hidden ? `${hidden} file${hidden === 1 ? '' : 's'} hidden by the list's filter ${hidden === 1 ? 'is' : 'are'} left as ${hidden === 1 ? 'it is' : 'they are'}.` : '',
  ].filter(Boolean).join('\n\n');
  const pick = await vscode.window.showWarningMessage(`Put back every pending change in ${paths.length} file${paths.length === 1 ? '' : 's'}?`,
    { modal: true, ...(detail ? { detail } : {}) }, 'Undo All');
  if (pick !== 'Undo All') return;
  await act('Undo all files', paths, async () => {
    for (const p of paths) {
      const rec = store.read(p);
      if (rec) await setFileText(p, rec.existed ? rec.text : null);
    }
  }, false);
}

async function compare(arg) {
  const t = threadOf(arg);
  const fsPath = (t && t.fsPath) || (arg && arg.fsPath) || activePath();
  if (!fsPath || !store.read(fsPath)) return;
  plainOptOut.delete(fsPath);
  const column = vscode.window.tabGroups.activeTabGroup.viewColumn;
  await openReview(fsPath, { viewColumn: column });
  await closeTabIn(column, (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === fsPath);
}

// Close the first tab of the group in `column` matching `pick` (looked up now: tab objects go stale).
async function closeTabIn(column, pick) {
  const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
  const tab = group && group.tabs.find(pick);
  if (tab) await vscode.window.tabGroups.close(tab, true);
}

// Review any edits, not only Claude's: remember the file as it is now, then edit it.
async function snapshotFile() {
  const fsPath = activePath();
  if (!fsPath) return;
  if (files.has(fsPath)) {
    const pick = await vscode.window.showWarningMessage('This file still has changes to review. Start over from the file as it is now?', { modal: true }, 'Start over');
    if (pick !== 'Start over') return;
    store.remove(fsPath);
  }
  store.capture(fsPath, null, store.storeDir(), 'manual');
  recorded.add(fsPath);
  lastText.set(fsPath, vscode.window.activeTextEditor.document.getText());
  refreshFileAndRender(fsPath);
  vscode.window.setStatusBarMessage('Keep or Undo: snapshot taken. Edits from now on can be reviewed.', 4000);
}

async function showChangedFiles() {
  refreshAll();
  renderAll();
  const items = [...files.entries()].map(([p, e]) => ({
    label: path.basename(p),
    description: `${e.hunks.length} change${e.hunks.length === 1 ? '' : 's'}${e.rec.existed ? '' : ' · new file'}`,
    detail: p,
    fsPath: p,
  }));
  if (!items.length) { vscode.window.showInformationMessage('Keep or Undo: nothing to review.'); return; }
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Files awaiting review' });
  if (pick) await vscode.window.showTextDocument(vscode.Uri.file(pick.fsPath));
}

async function goTo(step) {
  const ed = vscode.window.activeTextEditor;
  const entry = ed && files.get(ed.document.uri.fsPath);
  if (!entry || !entry.hunks.length) return;
  const line = ed.selection.active.line;
  const starts = entry.hunks.map((h) => h.newStart);
  let i = step > 0 ? starts.findIndex((s) => s > line) : starts.map((s, j) => [s, j]).filter(([s]) => s < line).map(([, j]) => j).pop();
  if (i === undefined || i < 0) i = step > 0 ? 0 : starts.length - 1;
  const pos = new vscode.Position(Math.min(starts[i], ed.document.lineCount - 1), 0);
  ed.selection = new vscode.Selection(pos, pos);
  ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
}

// ---------- CodeLens ----------

class Lenses {
  constructor(emitter) { this.onDidChangeCodeLenses = emitter.event; }
  provideCodeLenses(doc) {
    if (doc.uri.scheme !== 'file' || !config().get('codeLens', true)) return [];
    const entry = files.get(doc.uri.fsPath);
    if (!entry) return [];
    const fsPath = doc.uri.fsPath;
    const n = entry.hunks.length;
    const KEYS = keyLabels();
    // ‹ › Undo File · Keep File are buttons in the editor's title bar, and "Change 1 of 3 · File 1 of 2" is in
    // the status bar, so the file itself only carries the links under each change.
    const lenses = [];
    // Like Cursor's Undo / Keep box at the bottom of each change: a CodeLens is drawn above its line, so it
    // goes on the line after the change (under the green lines; for a removal, under the red ones). A change
    // that ends the file has no line after it: its links go above it instead.
    entry.hunks.forEach((h, i) => {
      const r = hunkRange(doc, h);
      const below = h.newLines.length === 0 ? h.newStart : r.end.line + 1;
      const line = below < doc.lineCount ? below : r.start.line;
      const at = new vscode.Range(line, 0, line, 0);
      const arg = { fsPath, key: key(h) };
      lenses.push(
        new vscode.CodeLens(at, { title: `$(discard) Undo ${KEYS.reject}`, command: 'agentReview.rejectChange', arguments: [arg] }),
        new vscode.CodeLens(at, { title: `$(check) Keep ${KEYS.accept}`, tooltip: `Keep this change (${KEYS.accept})`, command: 'agentReview.acceptChange', arguments: [arg] }),
      );
    });
    return lenses;
  }
}

// ---------- activation ----------

// ---------- Agent Change panel ----------

// The panel tab "Agent Changes", drawn like Cursor's changed-files list (lib/filesView.js). Messages from the
// page are only acted on for files that are under review in this window.
let filesPanel = null;

function filesState() {
  const paths = shownOrder();
  const rels = paths.map((p) => vscode.workspace.asRelativePath(p));
  const names = filesView.displayNames(rels);
  return paths.map((p, i) => {
    const e = files.get(p);
    let added = 0, removed = 0;
    for (const h of e.hunks) { added += h.newLines.length; removed += h.oldLines.length; }
    return {
      path: p, rel: rels[i], name: names[i], added, removed, created: !e.rec.existed, where: whereOutside(p),
      icon: filesView.iconFor(path.basename(p)),
    };
  });
}

async function openForReview(fsPath) {
  if (reviewMode()) await compare({ fsPath });
  else await vscode.window.showTextDocument(vscode.Uri.file(fsPath), { preview: false });
  const ed = vscode.window.activeTextEditor;
  const entry = files.get(fsPath);
  if (ed && entry && entry.hunks.length && ed.document.uri.fsPath === fsPath) {
    const pos = new vscode.Position(Math.min(entry.hunks[0].newStart, ed.document.lineCount - 1), 0);
    ed.selection = new vscode.Selection(pos, pos);
    ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }
}

// Files under review in panel order (by workspace-relative path).
function filesOrder() {
  return [...files.keys()].sort((x, y) => vscode.workspace.asRelativePath(x).localeCompare(vscode.workspace.asRelativePath(y)));
}

// The list's filter, kept per workspace: the text typed above the list (lib/fileFilter.js) and whether files
// outside the workspace are hidden. The list, the next / previous file, the File n of m count and Keep All /
// Undo All only see the files it shows; the others stay under review, just out of the way.
function listFilter() {
  const state = extensionContext && extensionContext.workspaceState;
  const text = (state && state.get('agentReview.filter', '')) || '';
  return { text: typeof text === 'string' ? text : '', hideOutside: !!(state && state.get('agentReview.hideOutside', false)) };
}

async function setListFilter(change) {
  const state = extensionContext && extensionContext.workspaceState;
  if (!state) return;
  if ('text' in change) await state.update('agentReview.filter', String(change.text).slice(0, 500));
  if ('hideOutside' in change) await state.update('agentReview.hideOutside', !!change.hideOutside);
  renderStatus(); updateContext();
}

function shownTest() {
  const f = listFilter();
  const match = fileFilter.compile(f.text);
  return (p) => !(f.hideOutside && !inWorkspace(p)) && match(vscode.workspace.asRelativePath(p));
}

// The files the list shows, in its order.
function shownOrder() {
  const shown = shownTest();
  return filesOrder().filter(shown);
}

// The next / previous file to review, from the file in front, in panel order (wrapping around).
async function goFile(step) {
  refreshAll();
  const list = shownOrder();
  if (!list.length) { vscode.window.setStatusBarMessage(files.size ? 'Keep or Undo: the filter hides every file to review.' : 'Keep or Undo: nothing to review.', 3000); return; }
  const at = list.indexOf(activePath());
  const next = at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length;
  await openForReview(list[next]);
}

function reviewNext() { return goFile(1); }

// The same list can show in two places (under Claude Code's chat, or in the bottom panel), so one provider
// serves every view that is open.
class FilesPanel {
  constructor() { this.views = new Set(); this.badge = undefined; }

  resolveWebviewView(view) {
    this.views.add(view);
    this.view = view;
    this.label(view);
    view.webview.options = { enableScripts: true, enableCommandUris: false, localResourceRoots: [] };
    view.webview.html = filesView.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    view.onDidChangeVisibility(() => { if (view.visible) this.post(); });
    view.onDidDispose(() => { this.views.delete(view); if (this.view === view) this.view = [...this.views].pop() || null; });
    renderStatus();
  }

  setBadge(badge) {
    this.badge = badge;
    for (const v of this.views) this.label(v);
  }

  // Like Cursor's "2 Files" above the list. Under Claude Code's chat that is the view's title; in the bottom
  // panel the tab keeps "Agent Changes" (next to Terminal, "2 Files" alone says nothing) with the count beside it.
  label(v) {
    const n = this.badge ? this.badge.value : 0;
    const count = n ? `${n} File${n === 1 ? '' : 's'}` : '';
    v.badge = this.badge;
    if (v.viewType === 'agentReview.changesBesideClaude') { v.title = count || 'Agent Changes'; v.description = undefined; }
    else { v.title = 'Agent Changes'; v.description = count || undefined; }
  }

  post() {
    const shown = filesState();
    const checkpoints = checkpointsState();
    const f = listFilter();
    const filter = { text: f.text, hideOutside: f.hideOutside, total: files.size,
      outside: [...files.keys()].filter((p) => !inWorkspace(p)).length };
    for (const v of this.views) v.webview.postMessage({ type: 'state', files: shown, checkpoints, filter });
  }

  async onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    const p = typeof m.path === 'string' && files.has(m.path) && inScope(m.path) ? m.path : null;
    if (m.type === 'filter') { if (typeof m.text === 'string') await setListFilter({ text: m.text }); return; }
    if (m.type === 'hideOutside') { await setListFilter({ hideOutside: m.value === true }); return; }
    switch (m.type) {
      case 'ready': this.post(); return;
      case 'open': if (p) await openForReview(p); return;
      case 'keep': if (p) await acceptFile({ fsPath: p }); return;
      case 'undo': if (p) await rejectFile({ fsPath: p }); return;
      case 'keepAll': await acceptAll(); return;
      case 'undoAll': await rejectAll(); return;
      case 'review': await reviewNext(); return;
      case 'takeBack': await queue(undo); return;
      case 'redoDecision': await queue(redo); return;
      case 'restoreCheckpoint': if (typeof m.id === 'string') await restoreCheckpoint(m.id); return;
      case 'redoRestore': await redoRestore(); return;
      case 'cpFiles': {
        const t = findTurn(m.id);
        const list = t ? turnFilesState(t) : [];
        for (const v of this.views) v.webview.postMessage({ type: 'cpFiles', id: m.id, files: list });
        return;
      }
      case 'openCpFile': if (typeof m.path === 'string') await openTurnFile(m.id, m.path); return;
      default:
    }
  }
}

// ---------- agent hooks (opt-in) ----------
// Upstream installed both hooks into the user's global agent settings on every start, without asking. Here
// nothing is written until the user confirms a dialog that lists every file and hook entry ("Set Up Agent
// Hooks…"), or turns agentReview.manageHook / manageCodexHook on. A hook copy that differs from the
// files this version ships (an older version, or edited by something else) is reported, not overwritten,
// unless the matching manage setting is on.
const AGENTS = {
  claude: { label: 'Claude Code', setup: hookSetup, manage: 'manageHook',
    after: 'start a new Claude Code session (or run /hooks in the open one)',
    // The VS Code extension, or the CLI's settings folder.
    detect: () => !!vscode.extensions.getExtension('anthropic.claude-code') || fs.existsSync(path.join(os.homedir(), '.claude')) },
  codex: { label: 'Codex', setup: codexHookSetup, manage: 'manageCodexHook',
    after: 'restart Codex, then trust the new hooks in /hooks (or Settings > Hooks)',
    detect: () => !!vscode.extensions.getExtension('openai.chatgpt')
      || fs.existsSync(process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) },
};
let extensionContext;

function hooksDisabled() {
  // Records kept elsewhere (as in tests): the hooks would record to ~/.agent-change-review instead.
  return !!process.env.CHANGE_REVIEW_DIR;
}

// One hook entry, for the dialogs that list what will change.
function entryLabel(e) {
  if (e.event === 'UserPromptSubmit') return 'UserPromptSubmit (at your next message, tells the agent which of its changes you kept or undid)';
  return e.matcher ? `${e.event} [${e.matcher}]` : e.event;
}

function describePlan(id) {
  const a = AGENTS[id];
  const p = a.setup.plan();
  const lines = [`${a.label}`, `  hook copy: ${p.dest}`, `  command: ${p.command}`];
  for (const x of p.plans) {
    const n = x.entries.length + (x.updated || 0);
    lines.push(`  ${x.file}: ${n ? x.entries.map(entryLabel).join(', ') + (x.updated ? ` (+${x.updated} updated)` : '') : 'already set up'}`);
  }
  return lines.join('\n');
}

function installAgent(id, quiet) {
  const a = AGENTS[id];
  try {
    a.setup.install();
    if (!quiet) vscode.window.showInformationMessage(`Keep or Undo: ${a.label} hook set up. To start recording, ${a.after}.`);
    return true;
  } catch (e) {
    vscode.window.showWarningMessage(`Keep or Undo couldn't set up the ${a.label} hook: ${e.message}`);
    return false;
  }
}

const tilde = (file) => { const home = os.homedir(); return file.startsWith(home + path.sep) ? '~' + file.slice(home.length) : file; };
const listNames = (ids) => ids.map((id) => AGENTS[id].label).join(' and ');
function detectedAgents() { return Object.keys(AGENTS).filter((id) => { try { return AGENTS[id].detect(); } catch { return false; } }); }

// Set up several agents at once, then say in one message what is left to do in each.
function installAgents(ids) {
  const done = ids.filter((id) => installAgent(id, true));
  if (!done.length) return;
  vscode.window.showInformationMessage(`Keep or Undo is set up for ${listNames(done)}. To start recording, `
    + done.map((id) => (done.length > 1 ? `${AGENTS[id].label}: ` : '') + AGENTS[id].after).join('; ') + '.');
}

// The command. `ids`: the agents to set up (from the start-up offer); by default the ones found on this machine.
async function setUpHooks(ids) {
  if (hooksDisabled()) {
    vscode.window.showWarningMessage('Keep or Undo: CHANGE_REVIEW_DIR is set, so set up the hooks by hand (see the README).');
    return;
  }
  const chosen = Array.isArray(ids);
  if (!chosen) ids = detectedAgents();
  if (!ids.length) ids = Object.keys(AGENTS);
  let detail;
  try { detail = ids.map(describePlan).join('\n\n'); } catch (e) {
    vscode.window.showWarningMessage(`Keep or Undo: can't read the agent settings: ${e.message}`);
    return;
  }
  const others = Object.keys(AGENTS).length > ids.length || !chosen;
  const ok = await vscode.window.showWarningMessage(`Set up Keep or Undo for ${listNames(ids)}?`,
    { modal: true, detail: `These files change (each is backed up as .bak first):\n\n${detail}` },
    'Set Up', ...(others ? ['Choose Agents…'] : []));
  if (ok === 'Choose Agents…') {
    const picks = await vscode.window.showQuickPick(
      Object.entries(AGENTS).map(([id, a]) => ({ id, label: a.label, picked: ids.includes(id) })),
      { canPickMany: true, title: 'Set up Keep or Undo for which agents?' });
    if (picks && picks.length) await setUpHooks(picks.map((x) => x.id));
    return;
  }
  if (ok === 'Set Up') installAgents(ids);
}

async function removeHooks() {
  const ok = await vscode.window.showWarningMessage('Remove the Keep or Undo hooks from Claude Code and Codex settings?',
    { modal: true, detail: 'Only this extension\'s hook entries are removed; the settings files are backed up as .bak first. Saved originals stay until you uninstall the extension.' }, 'Remove');
  if (ok !== 'Remove') return;
  const out = [];
  for (const a of Object.values(AGENTS)) {
    try {
      const n = Object.values(a.setup.uninstall().removed).reduce((s, v) => s + v, 0);
      out.push(`${a.label}: ${n} entr${n === 1 ? 'y' : 'ies'} removed`);
    } catch (e) { out.push(`${a.label}: ${e.message}`); }
  }
  vscode.window.showInformationMessage(`Keep or Undo: ${out.join('; ')}.`);
}

// At start, when a manage setting changes and when extensions change: keep the hook copies current, and offer
// setup (one click) for each agent found on this machine that isn't set up yet.
let hookCheck = null;
function checkHooks() {
  if (!hookCheck) hookCheck = checkHooksNow().catch(() => { /* offered again at next start */ }).finally(() => { hookCheck = null; });
  return hookCheck;
}

async function checkHooksNow() {
  if (hooksDisabled()) return;
  const installed = {};
  for (const [id, a] of Object.entries(AGENTS)) {
    let s;
    try { s = a.setup.status(); } catch { continue; }
    installed[id] = s.installed;
    const managed = config().get(a.manage, false);
    if (managed && (!s.installed || s.copy !== 'current')) { installed[id] = installAgent(id, s.installed); continue; }
    if (!s.installed || s.copy === 'current') continue;
    // An older (or changed) copy of the hook. When this version adds no hook entries, only our own files in
    // ~/.agent-change-review change: update them without asking.
    let adds = null;
    try { adds = [...new Set(a.setup.plan().plans.flatMap((x) => x.entries.map(entryLabel)))]; } catch { /* asked below */ }
    if (adds && !adds.length) { installAgent(id, true); continue; }
    const pick = await vscode.window.showWarningMessage(
      `Keep or Undo: the installed ${a.label} hook ${s.copy === 'missing' ? 'is missing files' : 'is from another version'}. Update it?`
        + (adds && adds.length ? ` This also adds: ${adds.join('; ')}.` : ''),
      'Update', 'Remove Hooks');
    if (pick === 'Update') installAgent(id, false);
    else if (pick === 'Remove Hooks') await removeHooks();
  }
  const state = extensionContext && extensionContext.globalState;
  if (!state || state.get('hooksOffered')) return; // "Don't Ask Again" (for every agent)
  const declined = state.get('hooksDeclined') || [];
  let offer = detectedAgents().filter((id) => installed[id] === false && !declined.includes(id));
  // Neither agent found and nothing set up: offer both, so the extension is never silently idle.
  if (!offer.length && !Object.values(installed).some(Boolean) && !detectedAgents().length) {
    offer = Object.keys(AGENTS).filter((id) => installed[id] === false && !declined.includes(id));
  }
  if (!offer.length) return;
  let files = [];
  try { files = [...new Set(offer.flatMap((id) => AGENTS[id].setup.plan().plans.map((x) => tilde(x.file))))]; } catch { /* listed by Details */ }
  const pick = await vscode.window.showInformationMessage(
    `Keep or Undo: set up review for ${listNames(offer)}? It adds a hook that saves each file before the agent edits it`
      + (files.length ? ` (in ${files.join(' and ')}, backed up first)` : '') + ', so you can Keep or Undo each change.',
    'Set Up', 'Details…', 'Not Now', 'Don\'t Ask Again');
  if (pick === 'Set Up') installAgents(offer);
  else if (pick === 'Details…') await setUpHooks(offer);
  else if (pick === 'Don\'t Ask Again') await state.update('hooksDeclined', [...new Set([...declined, ...offer])]);
}

function activate(context) {
  extensionContext = context;
  store.mkdirPrivate(store.storeDir());
  addedDeco = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  removedDeco = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    borderStyle: 'solid',
    borderWidth: '2px 0 0 0',
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  addedMark = vscode.window.createTextEditorDecorationType({
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  removedMark = vscode.window.createTextEditorDecorationType({
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  controller = vscode.comments.createCommentController(CONTROLLER_ID, 'Keep or Undo');
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusItem.command = 'agentReview.showChangedFiles';
  // The navigator for the file in front: ↑ change 2/5 ↓ · Accept file · Reject file.
  const navItem = (priority, text, command, tooltip) => {
    const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, priority);
    Object.assign(item, { text, command, tooltip });
    return item;
  };
  nav = {
    prev: navItem(99, '$(chevron-up)', 'agentReview.previousChange', 'Previous change'),
    pos: navItem(98, '', 'agentReview.nextChange', 'Next change'),
    next: navItem(97, '$(chevron-down)', 'agentReview.nextChange', 'Next change'),
    rejectFile: navItem(96, '', 'agentReview.rejectFile', 'Undo every change in this file'),
    acceptFile: navItem(95, '', 'agentReview.acceptFile', 'Keep every change in this file'),
  };
  codeLensEmitter = new vscode.EventEmitter();
  baseChanged = new vscode.EventEmitter();
  baseProvider = {
    onDidChange: baseChanged.event,
    provideTextDocumentContent(uri) {
      const fsPath = uri.with({ scheme: 'file' }).fsPath;
      return baseText(fsPath, store.read(fsPath)); // nothing to review: no difference
    },
  };

  turnProvider = {
    provideTextDocumentContent(uri) {
      const [id, side] = String(uri.query).split('.');
      const fsPath = uri.with({ scheme: 'file', query: '' }).fsPath;
      const change = turnChange(findTurn(id), fsPath);
      const text = change && (side === 'before' ? change.before : change.after);
      return typeof text === 'string' ? text : '';
    },
  };

  filesPanel = new FilesPanel();
  // The list goes under Claude Code's chat in the side bar when Claude Code is there to put it under.
  const noteClaudeCode = () => vscode.commands.executeCommand('setContext', 'agentReview.hasClaudeCode', !!vscode.extensions.getExtension('anthropic.claude-code'));
  noteClaudeCode();
  const reg = (id, fn) => vscode.commands.registerCommand(`agentReview.${id}`, fn);
  context.subscriptions.push(
    addedDeco, removedDeco, addedMark, removedMark, controller, statusItem, codeLensEmitter,
    vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, baseProvider),
    vscode.workspace.registerTextDocumentContentProvider(TURN_SCHEME, turnProvider),
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, new Lenses(codeLensEmitter)),
    vscode.window.registerWebviewViewProvider('agentReview.changes', filesPanel),
    vscode.window.registerWebviewViewProvider('agentReview.changesBesideClaude', filesPanel),
    vscode.languages.registerHoverProvider({ scheme: 'file' }, { provideHover }),
    vscode.window.onDidChangeTextEditorSelection(() => updateCursor()),
    ...Object.values(nav),
    reg('acceptChange', acceptChange),
    reg('rejectChange', rejectChange),
    reg('acceptFile', acceptFile),
    reg('rejectFile', rejectFile),
    reg('acceptAll', acceptAll),
    reg('rejectAll', rejectAll),
    reg('undo', undo),
    reg('redo', redo),
    reg('editorUndo', editorUndo),
    reg('editorRedo', editorRedo),
    reg('compare', compare),
    reg('openPlain', openPlain),
    baseChanged,
    vscode.window.tabGroups.onDidChangeTabs(() => { syncTabsSoon(); later('all', renderAll); }),
    reg('showChangedFiles', showChangedFiles),
    reg('snapshotFile', snapshotFile),
    reg('refresh', () => { refreshAll(); renderAll(); }),
    reg('reviewNext', reviewNext),
    reg('setUpHooks', () => setUpHooks()),
    reg('restoreCheckpoint', () => restoreCheckpoint()),
    reg('redoRestore', redoRestore),
    reg('removeHooks', removeHooks),
    reg('nextChange', () => goTo(1)),
    reg('previousChange', () => goTo(-1)),
    reg('nextFile', () => goFile(1)),
    reg('previousFile', () => goFile(-1)),
    reg('keepFileButton', () => acceptFile()),
    reg('undoFileButton', () => rejectFile()),
    vscode.workspace.onWillSaveTextDocument((e) => { if (e.document.uri.scheme === 'file') saves.set(e.document.uri.fsPath, Date.now()); }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.scheme !== 'file' || e.contentChanges.length === 0) return;
      const p = e.document.uri.fsPath;
      const prev = lastText.get(p);
      if (!writing.has(p)) {
        // Typing leaves the document dirty; an undo/redo has a reason; a reload from disk (Claude) neither.
        if (e.reason === undefined && !e.document.isDirty) noteReload(p, e.document);
        // An undo from the Edit menu or another command (Cmd+Z runs editorUndo, which checks its own).
        else if (e.reason === vscode.TextDocumentChangeReason.Undo && prev !== undefined && !guarding.has(p)
          && undoesClaude(p, prev, e.document.getText())) {
          guarding.add(p);
          undoChain = undoChain.then(() => keepClaudeEdit(e.document, prev)).catch(() => {})
            .then(() => { guarding.delete(p); afterChange(p); });
        }
      }
      if (recorded.has(p) || lastText.has(p)) lastText.set(p, e.document.getText());
      afterChange(p);
    }),
    vscode.workspace.onDidOpenTextDocument((d) => {
      if (d.uri.scheme !== 'file' || !store.read(d.uri.fsPath)) return;
      lastText.set(d.uri.fsPath, d.getText());
      later(d.uri.fsPath, () => refreshFileAndRender(d.uri.fsPath));
    }),
    vscode.workspace.onDidCloseTextDocument((d) => { lastText.delete(d.uri.fsPath); }),
    // A plain tab waiting for its editor (to know the line it was opened at) is swapped the moment it shows:
    // every millisecond it stays a plain editor is a visible flash before the review.
    vscode.window.onDidChangeVisibleTextEditors(() => { if (plainTabWaiting()) syncTabsSoon(0); later('all', renderAll); }),
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      updateContext();
      syncTabsSoon();
    }),
    // Claude Code or Codex installed (or removed) while VS Code runs: place the list, offer setup.
    vscode.extensions.onDidChange(() => { noteClaudeCode(); return checkHooks(); }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('agentReview.manageHook') || e.affectsConfiguration('agentReview.manageCodexHook')) checkHooks();
      if (e.affectsConfiguration('agentReview.cursorColors')) ensureCursorColors();
      if (e.affectsConfiguration('agentReview.checkpoints')) { try { turns.setEnabled(checkpointsOn()); } catch { /* hooks keep their last choice */ } }
      if (e.affectsConfiguration('agentReview.includeOutsideWorkspace')) refreshAll();
      if (e.affectsConfiguration('agentReview')) renderAll();
    }),
  );

  // Baselines written by the hook appear here as soon as Claude starts an edit.
  try {
    const watcher = fs.watch(store.storeDir(), () => later('store', () => { refreshAll(); renderAll(); }, 250));
    context.subscriptions.push({ dispose: () => watcher.close() });
  } catch { /* fall back to the poll below */ }
  // Files Claude changes that aren't open in an editor (for the status bar count), and a missed watch event.
  const poll = setInterval(() => { refreshAll(); renderAll(); }, 3000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });

  store.prune(7);
  // Checkpoints: the hooks save file states unless they are turned off; new ones show in the list.
  try {
    turns.setEnabled(checkpointsOn());
    store.mkdirPrivate(turns.dir());
    const tw = fs.watch(turns.dir(), () => later('filesPanel', () => filesPanel && filesPanel.post(), 300));
    context.subscriptions.push({ dispose: () => tw.close() });
  } catch { /* the poll still refreshes the list */ }
  setTimeout(() => { try { turns.prune(); } catch { /* next start */ } }, 10000);
  refreshAll();
  renderAll();
  checkHooks();
  // The original Marketplace extension uses the same command and setting ids: both running at once break
  // each other's reviews, and its hooks would keep running in your agents.
  if (vscode.extensions.getExtension('smithp.change-by-change-review')) {
    vscode.window.showWarningMessage('The original Keep or Undo extension (smithp) is also installed. Uninstall it and restart: the two conflict, and its hooks stay in your agent settings until it is removed.');
  }
  // For the integration tests: the changes the extension tracks for a file.
  return { _test: {
    hunks: (p) => { refresh(p); const e = files.get(p); return e ? e.hunks.map(key) : []; },
    panel: filesPanel,
    filesState,
    bars: (p) => ((threadsByFile.get(p) || {}).list || []).map((t) => ({ line: t.range.start.line, open: t.collapsibleState === vscode.CommentThreadCollapsibleState.Expanded })),
  } };
}

function deactivate() {
  for (const shown of threadsByFile.values()) for (const t of shown.list) t.dispose();
}

module.exports = {
  _withCursorColors: withCursorColors,
  _forgetRewind: () => { lastRewind = null; }, activate, deactivate };
