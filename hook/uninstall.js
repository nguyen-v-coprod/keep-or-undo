#!/usr/bin/env node
'use strict';
// node hook/uninstall.js [settings.json ...]
// Takes the Claude Code hook out of every settings file it was added to and deletes the hook copy in
// ~/.agent-change-review/hook. Everything else in the settings is kept (old file saved as settings.json.bak).
// It never fails: problems are printed and it exits 0.
const { uninstall } = require('./setup');

try {
  const { removed } = uninstall({ files: process.argv.slice(2) });
  for (const [file, n] of Object.entries(removed)) {
    console.log(`${file}: ${n ? `removed ${n} hook entr${n === 1 ? 'y' : 'ies'} (old file kept as settings.json.bak)` : 'no hook entries'}`);
  }
} catch (e) {
  console.error(`could not remove the Claude Code hook: ${e.message}`);
}
