'use strict';
const path = require('path');

// The files a Codex patch touches, both sides of a move included, resolved against `cwd`. Codex sends the
// apply_patch text as tool_input.command and parses it leniently, as this does: the text may be wrapped in a
// <<'EOF' heredoc, and whitespace around the markers is ignored, except inside an Update File hunk, where
// only trailing whitespace is: an indented "*** Update File:" line there is a context line of the file.
const HEADER = /^\*\*\* (Add File|Delete File|Update File): (.+)$/;
const MOVE = /^\*\*\* Move to: (.+)$/;

function patchPaths(command, cwd) {
  if (typeof command !== 'string') return [];
  const lines = command.split(/\r?\n/);
  const begin = lines.findIndex((line) => line.trim() === '*** Begin Patch');
  if (begin < 0) return [];
  const files = new Set();
  let inUpdate = false;
  for (const line of lines.slice(begin + 1)) {
    const marker = inUpdate ? line.trimEnd() : line.trim();
    if (marker === '*** End Patch') break;
    const header = HEADER.exec(marker);
    const move = !header && inUpdate && MOVE.exec(marker);
    if (header) {
      files.add(path.resolve(cwd, header[2]));
      inUpdate = header[1] === 'Update File';
    } else if (move) {
      files.add(path.resolve(cwd, move[1]));
    }
  }
  return [...files];
}

// A patch sent through the shell (`apply_patch <<'EOF' …`, optionally after `cd <dir> &&`), which Codex
// applies itself instead of running the command. Its paths are relative to that directory.
function shellPatchPaths(command, cwd) {
  if (typeof command !== 'string' || !/\bapply_?patch\b/.test(command)) return [];
  const cd = /^\s*cd\s+(?:'([^']*)'|"([^"]*)"|([^\s&;|]+))\s*&&/.exec(command);
  return patchPaths(command, cd ? path.resolve(cwd, cd[1] ?? cd[2] ?? cd[3]) : cwd);
}

module.exports = { patchPaths, shellPatchPaths };
