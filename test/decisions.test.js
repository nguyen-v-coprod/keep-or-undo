'use strict';
// What the agent is told about the user's Keep / Undo decisions (lib/decisions.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { sandbox, mode } = require('./helpers');
const home = sandbox();
const decisions = require('../lib/decisions');

const file = path.join(home, 'proj', 'src', 'a.js');
const undid = (extra = {}) => ({ path: file, action: 'undid', sessions: ['s1'], hunks: [{ line: 3, theirs: ['x'], now: ['y'] }], ...extra });

test('private files; told once per session; another session hears nothing', () => {
  const id = decisions.add(undid());
  if (process.platform !== 'win32') {
    assert.strictEqual(mode(decisions.dir()), 0o700);
    assert.strictEqual(mode(path.join(decisions.dir(), 'journal.json')), 0o600);
  }
  assert.deepStrictEqual(decisions.pending('s2'), []);
  assert.deepStrictEqual(decisions.pending('s1').map((e) => e.id), [id]);
  decisions.markTold('s1', [id]);
  assert.deepStrictEqual(decisions.pending('s1'), []);
  assert.strictEqual(decisions.drop(id), false, 'already told: cannot be taken back silently');
});

test('a rewind drops what was decided since and not told yet', async () => {
  const told = decisions.add(undid());
  decisions.markTold('s1', [told]);
  await new Promise((r) => setTimeout(r, 5));
  const time = Date.now();
  await new Promise((r) => setTimeout(r, 5));
  const later = decisions.add(undid());
  const laterTold = decisions.add(undid());
  decisions.markTold('s1', [laterTold]);
  decisions.dropSince(time);
  const ids = decisions.entries().map((e) => e.id);
  assert.ok(ids.includes(told) && ids.includes(laterTold));
  assert.ok(!ids.includes(later));
});

test('the note: paths relative to the project, sizes capped, odd characters made harmless', () => {
  const long = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const hunks = Array.from({ length: 12 }, (_, i) => ({ line: i + 1, theirs: long, now: [] }));
  const note = decisions.text([undid({ hunks }), { path: path.join(home, 'proj', 'evil\nname\u0007.js'), action: 'kept', sessions: ['s1'], hunks: [{ line: 1 }] },
    { path: '/elsewhere/b.js', action: 'undid', deleted: true, sessions: ['s1'], hunks: [] }], path.join(home, 'proj'));
  assert.match(note, /^Agent Change Review: since your last turn/);
  assert.match(note, /\n- src\/a\.js: UNDID your changes \(lines 1, 2/);
  assert.match(note, /… \(14 more lines\)/);
  assert.match(note, /… and 4 more changes in this file/);
  assert.match(note, /\n- evil name .js: kept your change \(line 1\)\./, 'no line break or control character from a file name');
  assert.match(note, /\n- \/elsewhere\/b\.js: undid it: this file you created was deleted\./);
  assert.ok(note.length <= 6100);
  assert.strictEqual(decisions.text([], home), '');
});
