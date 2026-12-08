#!/usr/bin/env node
'use strict';
// Codex hook. Before apply_patch it remembers each file as it was before Codex's first edit; around shell
// commands (before and after) it does the same for every file the command changes, so the editor can offer
// Accept / Reject per change. A patch sent through the shell (`apply_patch <<'EOF'`), which Codex applies
// itself, has its files remembered before the command too.
// When you send a message (UserPromptSubmit) it tells Codex which of its changes you kept or undid since its
// last turn (written by the extension; agentReview.tellAgent). That note is the only thing it ever
// prints: it never returns a permission decision, changes tool input, or blocks a prompt or a reply.
// (Upstream's Stop hook, which made Codex continue to add a "Files changed" list, is gone.)
const path = require('path');
const crypto = require('crypto');
let store, bash, patchPaths, shellPatchPaths;
try {
  store = require('./store');
  bash = require('./bash');
  ({ patchPaths, shellPatchPaths } = require('./patch'));
} catch {
  store = require('../../lib/store');
  bash = require('../../lib/bash');
  ({ patchPaths, shellPatchPaths } = require('../../lib/patch'));
}
let turns = null;
try { turns = require('./turns'); } catch { try { turns = require('../../lib/turns'); } catch { /* no checkpoints */ } }
const safe = (fn) => { try { fn(); } catch { /* the review doesn't depend on it */ } };
let decisions = null;
try { decisions = require('./decisions'); } catch { try { decisions = require('../../lib/decisions'); } catch { /* edits are still recorded */ } }

function captureFile(session, file) {
  try { store.capture(file, session, store.storeDir(), 'codex'); } catch { /* another path may still be readable */ }
}

// The note for Codex's next turn, or nothing. Marked as told only once it is printed (see below).
function promptNote(session, cwd) {
  if (!decisions || !session) return null;
  const list = decisions.pending(session);
  const note = decisions.text(list, cwd);
  if (!note) return null;
  return { output: { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note } },
    told: () => decisions.markTold(session, list.map((e) => e.id)) };
}

function captureEvent(event) {
  const ti = event.tool_input || {};
  const cwd = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  const session = typeof event.session_id === 'string' ? event.session_id : null;
  const pre = event.hook_event_name === 'PreToolUse';
  if (event.hook_event_name === 'UserPromptSubmit') {
    if (turns && session) safe(() => turns.start(session, 'codex', cwd, event.prompt));
    return promptNote(session, cwd);
  }
  if (event.tool_name === 'Bash') {
    if (typeof ti.command !== 'string') return;
    const key = 'codex-' + (event.tool_use_id
      || crypto.createHash('sha256').update(`${session}\0${ti.command}`).digest('hex').slice(0, 32));
    if (pre) {
      for (const file of shellPatchPaths(ti.command, cwd)) captureFile(session, file); // reviewed outside git too
      const workdir = typeof (ti.workdir || ti.cwd) === 'string' ? (ti.workdir || ti.cwd) : '.';
      bash.before(path.resolve(cwd, workdir), key, undefined, ti.command);
    } else if (event.hook_event_name === 'PostToolUse') bash.after(key, session, store.storeDir(), 'codex');
    return;
  }
  if (!pre && event.hook_event_name !== 'PostToolUse') return;
  const files = event.tool_name === 'apply_patch' ? patchPaths(ti.command, cwd) : [];
  // Also accept file-specific events supplied by compatible tooling.
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(event.tool_name)) {
    const file = ti.file_path || ti.notebook_path;
    if (typeof file === 'string') files.push(path.resolve(cwd, file));
  }
  for (const file of files) {
    const text = turns ? turns.fileText(file) : undefined;
    if (pre) {
      if (text !== undefined) safe(() => turns.noteBefore(session, 'codex', file, text, 'edit'));
      captureFile(session, file);
    } else {
      try { store.rememberFile(file); } catch { /* only rewinds depend on it */ }
      if (text !== undefined) safe(() => turns.noteAfter(session, file, text));
    }
  }
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { if (input.length < 16 * 1024 * 1024) input += chunk; });
  process.stdin.on('end', () => {
    try {
      const r = captureEvent(JSON.parse(input));
      if (r && r.output) { process.stdout.write(JSON.stringify(r.output)); r.told(); }
    } catch { /* capture must not block Codex */ }
  });
}

module.exports = { captureEvent };
