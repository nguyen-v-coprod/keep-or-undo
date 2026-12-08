'use strict';
// With the default keymap every everyday review action has a single-stroke key (no Ctrl+K chord), as in Cursor.
const test = require('node:test');
const assert = require('node:assert');
const pkg = require('../package.json');

const kb = pkg.contributes.keybindings;
const keymap = pkg.contributes.configuration.properties['agentReview.keymap'].default;
const activeIn = (b) => !/config\.agentReview\.keymap/.test(b.when || '')
  || new RegExp(`keymap == '${keymap}'`).test(b.when) || (/keymap != '(\w+)'/.test(b.when) && !b.when.includes(`!= '${keymap}'`));

for (const [command, platform] of [
  ['agentReview.acceptChange', 'key'], ['agentReview.rejectChange', 'key'],
  ['agentReview.acceptChange', 'mac'], ['agentReview.rejectChange', 'mac'],
  ['agentReview.acceptFile', 'key'], ['agentReview.rejectFile', 'key'],
  ['agentReview.nextChange', 'key'], ['agentReview.previousChange', 'key'],
  ['agentReview.editorUndo', 'key'], ['agentReview.editorRedo', 'key'],
]) {
  test(`${command} has a single-stroke ${platform === 'mac' ? 'macOS' : 'Windows/Linux'} key`, () => {
    const keys = kb.filter((b) => b.command === command && activeIn(b)).map((b) => b[platform] || b.key);
    assert.ok(keys.some((k) => k && !k.includes(' ')), `${command}: ${keys.join(', ')}`);
  });
}

test('keymap defaults to cursor with Ctrl+Y keep / Ctrl+N undo', () => {
  assert.strictEqual(keymap, 'cursor');
  const k = (c) => kb.filter((b) => b.command === c && /keymap == 'cursor'/.test(b.when)).map((b) => b.key);
  assert.deepStrictEqual(k('agentReview.acceptChange'), ['ctrl+y']);
  assert.deepStrictEqual(k('agentReview.rejectChange'), ['ctrl+n']);
});
