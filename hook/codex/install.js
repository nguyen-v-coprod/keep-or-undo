#!/usr/bin/env node
'use strict';
// node hook/codex/install.js [--yes] [hooks.json ...]
// Sets up the Codex hook by hand. Without --yes it only prints what it would change. Codex's own trust
// review is still required.
const { install, plan } = require('./setup');

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    const yes = args.includes('--yes');
    const targets = args.filter((a) => a !== '--yes');
    const p = plan({ targets });
    console.log(`Hook command: ${p.command}`);
    console.log(`Hook copy:    ${p.dest}`);
    for (const { file, entries, updated } of p.plans) {
      console.log(`${file}: ${entries.length || updated ? `${entries.map((e) => `${e.event}[${e.matcher}]`).join(', ')}${updated ? ` (+${updated} updated)` : ''}` : 'already configured'}`);
    }
    if (!yes) {
      console.log('\nNothing written. Run again with --yes to apply.');
    } else {
      install({ targets });
      console.log('Done. Restart Codex, then review and trust these hooks in /hooks (CLI) or Settings > Hooks (desktop).');
    }
  } catch (error) {
    console.error(`Setup failed: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { install };
