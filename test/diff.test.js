'use strict';
const test = require('node:test');
const assert = require('assert');
const D = require('../lib/diff');

const roundTrip = (oldText, newText) => {
  const hs = D.hunksOf(oldText, newText);
  let back = newText, fwd = oldText;
  for (const h of [...hs].reverse()) { back = D.rejectHunk(back, h); fwd = D.acceptHunk(fwd, h); }
  assert.strictEqual(back, oldText, 'undoing every change gives the old text');
  assert.strictEqual(fwd, newText, 'keeping every change gives the new text');
  return hs;
};

test('an added block next to equal lines sits where VS Code\'s diff draws it, so the links go right under the green', () => {
  const old = ['}', '', '// ---', '/**', ' * @brief Load', ' *', ' * @param id'].join('\n');
  const now = ['}', '', '// ---', '/**', ' * @brief Install', 'void set() {', '  x;', '}',
    '', '// ---', '/**', ' * @brief Load', ' *', ' * The clamp hook', ' *', ' * @param id'].join('\n');
  const hs = roundTrip(old, now);
  // Not "@brief Install … } / blank / // --- / /**" (pushed as far down as the equal lines allow): the block
  // ends at "}" and starts after it, where the indentation is lowest, as VS Code picks.
  assert.deepStrictEqual(hs[0].newLines, ['', '// ---', '/**', ' * @brief Install', 'void set() {', '  x;', '}']);
  assert.strictEqual(hs[0].newStart, 1);
  assert.deepStrictEqual(hs[1].newLines, [' *', ' * The clamp hook']);
});

test('a removed block slides the same way; a block with nothing equal around it stays put', () => {
  const old = ['int a;', '', 'void f() {', '  g();', '}', '', 'void h() {}'].join('\n');
  const now = ['int a;', '', 'void h() {}'].join('\n');
  const [h] = roundTrip(old, now);
  // Both places have unindented edges: on a tie VS Code keeps the first one.
  assert.deepStrictEqual(h.oldLines, ['', 'void f() {', '  g();', '}']);
  // Edges at lower indentation win: "}" / blank lines over the indented body.
  const [m] = roundTrip(['f() {', '  a();', '}', '', 'f() {', '  a();', '}', '', 'g();'].join('\n'), ['f() {', '  a();', '}', '', 'g();'].join('\n'));
  assert.deepStrictEqual(m.oldLines, ['f() {', '  a();', '}', ''], 'not "  a(); / } / blank / f() {"');
  const [k] = roundTrip('a\nb\nc', 'a\nX\nb\nc');
  assert.deepStrictEqual([k.newStart, k.newLines], [1, ['X']]);
});

test('neighbouring changes keep a line between them and do not merge', () => {
  const old = ['x', '', 'y', '', 'z'].join('\n');
  const now = ['x', '', 'new', '', 'y', '', 'z', '', 'more'].join('\n');
  const hs = roundTrip(old, now);
  for (let i = 1; i < hs.length; i++) assert.ok(hs[i].newStart > hs[i - 1].newStart + hs[i - 1].newLines.length, 'apart');
});
