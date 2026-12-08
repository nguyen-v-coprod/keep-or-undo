#!/usr/bin/env node
'use strict';
// node hook/codex/uninstall.js [hooks.json ...]
// Takes the Codex hook out of every hooks file it was added to and deletes the hook copy in
// ~/.agent-change-review/codex/hook. Everything else in hooks.json is kept (old file saved as
// hooks.json.bak). It never fails: problems are printed and it exits 0.
const { uninstall } = require('./setup');

if (require.main === module) {
  try {
    const { removed } = uninstall({ targets: process.argv.slice(2) });
    for (const [file, n] of Object.entries(removed)) {
      console.log(`${file}: ${n ? `removed ${n} hook entr${n === 1 ? 'y' : 'ies'} (old file kept as hooks.json.bak)` : 'no hook entries'}`);
    }
  } catch (e) {
    console.error(`could not remove the Codex hook: ${e.message}`);
  }
}

module.exports = { uninstall };
