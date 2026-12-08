#!/usr/bin/env node
'use strict';
// VS Code runs this when the extension is uninstalled (package.json "vscode:uninstall"), at its next restart.
// It removes both agents' hook entries and hook copies, then deletes ~/.agent-change-review entirely: the
// saved originals hold copies of your files and are useless without the extension.
const fs = require('fs');
const os = require('os');
const path = require('path');

for (const [agent, setup] of [['Claude Code', './setup'], ['Codex', './codex/setup']]) {
  try {
    const result = require(setup).uninstall();
    console.log(`${agent}: removed ${Object.values(result.removed).reduce((a, b) => a + b, 0)} hook entries.`);
  } catch (error) {
    console.error(`${agent}: could not remove hooks: ${error.message}`);
  }
}
try {
  fs.rmSync(path.join(os.homedir(), '.agent-change-review'), { recursive: true, force: true });
  console.log('Deleted ~/.agent-change-review.');
} catch (error) {
  console.error(`could not delete ~/.agent-change-review: ${error.message}`);
}
