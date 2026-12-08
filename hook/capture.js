#!/usr/bin/env node
'use strict';
// Claude Code hook. Before Edit / Write / MultiEdit / NotebookEdit it remembers the file as it was before
// Claude's first edit; around Bash and PowerShell (before and after) it does the same for every file the
// command changes, so the editor can offer Accept / Reject per change. After an edit it notes the file as
// Claude left it, so a later rewind to that point can bring the review back as it was then.
// When you send a message (UserPromptSubmit) it tells Claude which of its changes you kept or undid since
// its last turn (written by the extension; agentReview.tellAgent). That note is the only thing it
// ever adds to Claude's context; otherwise it prints nothing. It always exits 0: it never changes a
// permission decision or blocks a tool or a prompt. (Upstream's Stop hook, which pushed a "Files changed"
// list back into the conversation, is gone.)
const path = require('path');
const crypto = require('crypto');
let store, bash = null;
try { store = require('./store'); } catch { store = require('../lib/store'); } // installed copy / source tree
try { bash = require('./bash'); } catch { try { bash = require('../lib/bash'); } catch { /* Edit / Write still work */ } }
let decisions = null;
try { decisions = require('./decisions'); } catch { try { decisions = require('../lib/decisions'); } catch { /* edits are still recorded */ } }
let turns = null;
try { turns = require('./turns'); } catch { try { turns = require('../lib/turns'); } catch { /* no checkpoints */ } }
// Checkpoints must never get in the way of the review or of Claude.
const safe = (fn) => { try { fn(); } catch { /* the review doesn't depend on it */ } };

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { if (input.length < 16 * 1024 * 1024) input += c; });
process.stdin.on('end', () => {
  let settleAfter = null;
  try {
    const event = JSON.parse(input);
    const session = typeof event.session_id === 'string' ? event.session_id : null;
    const ti = event.tool_input || {};
    const cwd = typeof event.cwd === 'string' ? event.cwd : process.cwd();
    // Shell commands this session left running in the background: what they changed since the last look.
    // At a new message first, so it goes to the turn that started them; after a tool event's own work, so a
    // slow look never holds up recording an edit within the hook's time limit.
    if (bash && session) {
      if (event.hook_event_name === 'UserPromptSubmit') safe(() => bash.settle(session));
      else settleAfter = session;
    }
    if (event.hook_event_name === 'UserPromptSubmit') {
      if (turns && session) safe(() => turns.start(session, 'claude', cwd, event.prompt));
      if (!decisions || !session) return;
      const list = decisions.pending(session);
      const note = decisions.text(list, cwd);
      if (!note) return;
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: note } }));
      decisions.markTold(session, list.map((e) => e.id));
      return;
    }
    if (event.tool_name === 'Bash' || event.tool_name === 'PowerShell') {
      if (!bash) return;
      // One key for the command's before and after: its tool-use id, or the session and the command.
      const key = 'claude-' + (event.tool_use_id
        || crypto.createHash('sha256').update(`${session}\0${ti.command}`).digest('hex').slice(0, 32));
      if (event.hook_event_name === 'PostToolUse' && ti.run_in_background === true) bash.keepOpen(key, session);
      else if (/^PostToolUse/.test(event.hook_event_name || '')) bash.after(key, session);
      else if (event.hook_event_name === 'PreToolUse') bash.before(cwd, key, undefined, ti.command);
      return;
    }
    const pre = event.hook_event_name === 'PreToolUse';
    if (!pre && !/^PostToolUse/.test(event.hook_event_name || '')) return;
    let file = ti.file_path || ti.notebook_path;
    if (typeof file !== 'string' || !file) return;
    if (!path.isAbsolute(file)) file = path.resolve(cwd, file);
    if (pre) {
      if (turns) safe(() => { const t = turns.fileText(file); if (t !== undefined) turns.noteBefore(session, 'claude', file, t, 'edit'); });
      store.capture(file, session);
    } else {
      store.rememberFile(file); // the file as Claude left it, for rewinds
      if (turns) safe(() => { const t = turns.fileText(file); if (t !== undefined) turns.noteAfter(session, file, t); });
    }
  } catch {
    // never get in Claude's way
  } finally {
    if (settleAfter) safe(() => bash.settle(settleAfter));
  }
});
