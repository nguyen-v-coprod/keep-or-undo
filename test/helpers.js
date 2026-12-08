'use strict';
// Every test file runs in its own process (node --test) with HOME pointed at a fresh temp folder, so nothing
// touches the real ~/.claude, ~/.codex or ~/.agent-change-review.
const fs = require('fs');
const os = require('os');
const path = require('path');

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'acr-test-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const k of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CHANGE_REVIEW_DIR', 'CLAUDE_REVIEW_DIR', 'GIT_DIR', 'GIT_WORK_TREE']) delete process.env[k];
  // A git identity for test commits, and no user/system config influencing the result.
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
  return home;
}

const mode = (p) => fs.statSync(p).mode & 0o777;

module.exports = { sandbox, mode };
