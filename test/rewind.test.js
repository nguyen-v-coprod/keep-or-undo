'use strict';
// Rewinds: a file put back to an earlier content gets its review back to how it was then.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { sandbox } = require('./helpers');
const home = sandbox();
const store = require('../lib/store');

const f = path.join(home, 'proj', 'a.js');
fs.mkdirSync(path.dirname(f), { recursive: true });
const setFile = (t) => { if (t === null) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, t); };
const state = () => { const r = store.read(f); return { base: r.text, resolved: !!r.resolved, existed: r.existed }; };
const settle = () => store.rememberFile(f); // what the extension / PostToolUse hook do after each change

test('rewind to a moment with pending changes brings them back as pending', () => {
  setFile('A\n');
  store.capture(f, 's'); // Claude, prompt 1: before the edit
  setFile('B\n'); settle(); // edit lands (pending, base A)
  store.resolve(f, 'B\n'); settle(); // user accepts
  store.capture(f, 's'); // Claude, prompt 2
  setFile('C\n'); settle();
  store.resolve(f, 'C\n'); settle(); // accepted too
  assert.deepStrictEqual(state(), { base: 'C\n', resolved: true, existed: true });

  // Rewind to before prompt 2: at that time B was accepted, so nothing is pending.
  setFile('B\n');
  const past = store.recall(f, 'B\n');
  assert.deepStrictEqual({ base: past.text, resolved: past.resolved }, { base: 'B\n', resolved: true });
  store.restore(f, past); settle();
  assert.deepStrictEqual(state(), { base: 'B\n', resolved: true, existed: true });
});

test('rewind past an unreviewed prompt shows its diffs again', () => {
  store.capture(f, 's'); // prompt 3 (record was resolved: new capture, base B)
  setFile('D\n'); settle(); // pending, not reviewed
  store.capture(f, 's'); // prompt 4 (still pending: base stays B)
  setFile('E\n'); settle();
  store.resolve(f, 'E\n'); settle(); // user accepts everything
  setFile('D\n'); // rewind to before prompt 4
  const past = store.recall(f, 'D\n');
  store.restore(f, past); settle();
  assert.deepStrictEqual(state(), { base: 'B\n', resolved: false, existed: true }, 'B -> D pending again');
});

test('rewind before a created file deletes it and drops it from review', () => {
  const g = path.join(home, 'proj', 'new.js');
  store.capture(g, 's');
  fs.writeFileSync(g, 'x\n'); store.rememberFile(g);
  store.resolve(g, 'x\n'); store.rememberFile(g);
  fs.rmSync(g);
  const past = store.recall(g, null);
  assert.ok(past && past.existed === false && past.resolved === false);
  store.restore(g, past);
  assert.strictEqual(store.read(g).existed, false);
});

test('a change to content never seen before is left alone', () => {
  assert.strictEqual(store.recall(f, 'never seen\n'), null);
});

test('going back to the current state is not a rewind', () => {
  const cur = fs.readFileSync(f, 'utf8');
  store.rememberFile(f);
  assert.strictEqual(store.recall(f, cur), null);
});

test('history survives a new capture and other writes, and stays bounded', () => {
  const r = store.read(f);
  assert.ok(r.history.length > 3 && Object.keys(r.texts).length >= 2);
  store.update(f, 'Z\n'); // e.g. Accept change
  assert.strictEqual(store.read(f).history.length, r.history.length);
  for (let i = 0; i < 100; i++) { setFile(`v${i}\n`); settle(); }
  const after = store.read(f);
  assert.ok(after.history.length <= 60);
  for (const h of after.history) assert.ok(after.texts[h.base] !== undefined, 'every state keeps its baseline');
});
