#!/usr/bin/env node
'use strict';
// node hook/install.js [--yes] [settings.json ...]
// Sets up the Claude Code hook by hand (the extension's "Set Up Agent Hooks…" command does the same).
// Without --yes it only prints what it would change.
const { install, plan } = require('./setup');

const args = process.argv.slice(2);
const yes = args.includes('--yes');
const files = args.filter((a) => a !== '--yes');
const p = plan({ files });
console.log(`Hook command: ${p.command}`);
console.log(`Hook copy:    ${p.dest}`);
for (const { file, entries } of p.plans) {
  console.log(`${file}: ${entries.length ? entries.map((e) => `${e.event}[${e.matcher}]`).join(', ') : 'already set up'}`);
}
if (!yes) {
  console.log('\nNothing written. Run again with --yes to apply.');
} else {
  const { added } = install({ files });
  for (const [file, n] of Object.entries(added)) console.log(`${file}: ${n ? `added ${n} hook entr${n === 1 ? 'y' : 'ies'} (old file kept as settings.json.bak)` : 'already set up'}`);
}
