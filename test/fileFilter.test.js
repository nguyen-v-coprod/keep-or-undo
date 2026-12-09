'use strict';
const test = require('node:test');
const assert = require('assert');
const { compile } = require('../lib/fileFilter');

const paths = ['src/a.c', 'src/b.h', 'src/sub/c.c', 'test/t.c', 'lib/test/x.js', 'README.md', '/home/u/.claude/worktrees/w/src/a.c'];
const pick = (text) => paths.filter(compile(text));

test('a term without glob characters is looked for anywhere in the path, case ignored', () => {
  assert.deepStrictEqual(pick('readme'), ['README.md']);
  assert.deepStrictEqual(pick('src/'), ['src/a.c', 'src/b.h', 'src/sub/c.c', '/home/u/.claude/worktrees/w/src/a.c']);
});

test('a glob without / matches a name in any folder; with / it starts at the workspace folder', () => {
  assert.deepStrictEqual(pick('*.c'), ['src/a.c', 'src/sub/c.c', 'test/t.c', '/home/u/.claude/worktrees/w/src/a.c']);
  assert.deepStrictEqual(pick('src/**'), ['src/a.c', 'src/b.h', 'src/sub/c.c']);
  assert.deepStrictEqual(pick('src/*.{c,h}'), ['src/a.c', 'src/b.h']);
  assert.deepStrictEqual(pick('**/test'), ['test/t.c', 'lib/test/x.js'], 'a folder matches with all it holds');
  assert.deepStrictEqual(pick('[ab].c'), ['src/a.c', '/home/u/.claude/worktrees/w/src/a.c']);
});

test('commas separate terms (not inside braces) and ! leaves matches out', () => {
  assert.deepStrictEqual(pick('*.c, !test/**'), ['src/a.c', 'src/sub/c.c', '/home/u/.claude/worktrees/w/src/a.c']);
  assert.deepStrictEqual(pick('!test'), ['src/a.c', 'src/b.h', 'src/sub/c.c', 'README.md', '/home/u/.claude/worktrees/w/src/a.c']);
  assert.deepStrictEqual(pick('*.{h,md}'), ['src/b.h', 'README.md']);
});

test('an empty filter shows everything; Windows separators and odd input do not throw', () => {
  assert.strictEqual(compile('').empty, true);
  assert.strictEqual(compile(' , ,!').empty, true);
  assert.strictEqual(pick('').length, paths.length);
  assert.ok(compile('src/*.c')('src\\a.c'));
  for (const odd of ['[', '{a,', '***', '(', '\\', '[]]']) assert.doesNotThrow(() => pick(odd));
});
