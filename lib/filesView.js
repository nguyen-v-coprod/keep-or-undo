'use strict';
// The "Agent Changes" panel, drawn like Cursor's changed-files list: a header that folds the list, with
// Undo All / Keep All / Review, then one row per file with its icon, name and +added / −removed lines.
// Clicking a row opens its review; hovering a row shows Undo / Keep for that file.
//
// Security: the page loads nothing from outside (default-src 'none'), runs only its own script (nonce),
// builds the list with textContent (file names are never parsed as HTML), and can only send the messages
// handled in extension.js, each of which is checked against the files under review there.

const crypto = require('crypto');

// Short label + colour class for a file's icon, by name / extension (roughly the usual icon-theme colours).
const ICONS = [
  [/^cmakelists\.txt$|\.cmake$/i, 'M', 'cmake'],
  [/^dockerfile/i, 'D', 'docker'],
  [/\.(tsx|jsx)$/i, '⚛', 'react'],
  [/\.(ts|mts|cts)$/i, 'TS', 'ts'],
  [/\.(js|mjs|cjs)$/i, 'JS', 'js'],
  [/\.py$/i, 'PY', 'py'],
  [/\.(cpp|cc|cxx|hpp|hh|hxx)$/i, 'C++', 'cpp'],
  [/\.(c|h)$/i, 'C', 'c'],
  [/\.(md|markdown)$/i, 'M↓', 'md'],
  [/\.(json|jsonc)$/i, '{}', 'json'],
  [/\.(ya?ml|toml|ini)$/i, '⚙', 'conf'],
  [/\.(css|scss|less)$/i, '#', 'css'],
  [/\.(html?|vue|svelte)$/i, '<>', 'html'],
  [/\.(rs)$/i, 'RS', 'rs'],
  [/\.(go)$/i, 'GO', 'go'],
  [/\.(sh|bash|zsh|ps1)$/i, '$', 'sh'],
  [/\.(kicad_\w+)$/i, 'K', 'kicad'],
];

function iconFor(name) {
  for (const [re, label, cls] of ICONS) if (re.test(name)) return { label, cls };
  return { label: '≡', cls: 'plain' };
}

// Names as Cursor shows them: the file name alone when it is unique in the list, otherwise
// "top-folder/…/name", or "…/parent/name" when that is still ambiguous.
function displayNames(relPaths) {
  const parts = relPaths.map((p) => p.split(/[\\/]/));
  const base = (ps) => ps[ps.length - 1];
  const count = (key) => (list) => list.reduce((m, x) => m.set(key(x), (m.get(key(x)) || 0) + 1), new Map());
  const byBase = count(base)(parts);
  const withTop = (ps) => (ps.length > 2 ? `${ps[0]}/…/${base(ps)}` : ps.join('/'));
  const byTop = count(withTop)(parts.filter((ps) => byBase.get(base(ps)) > 1));
  return parts.map((ps) => {
    if (byBase.get(base(ps)) === 1) return base(ps);
    if (byTop.get(withTop(ps)) === 1) return withTop(ps);
    return ps.length > 2 ? `…/${ps.slice(-2).join('/')}` : ps.join('/');
  });
}

function html(webview) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const csp = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style nonce="${nonce}">
  body { margin: 0; padding: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: transparent; }
  .box { margin: 6px 8px; border: 1px solid var(--vscode-panel-border, var(--vscode-widget-border, rgba(128,128,128,.35))); border-radius: 6px; overflow: hidden; }
  header { display: flex; align-items: center; gap: 6px; padding: 4px 6px; user-select: none; }
  /* Both lists fold, like a dropdown: a chevron and the list's name; folded or not is remembered. */
  button.fold { display: flex; align-items: center; gap: 4px; flex: 1; min-width: 0; padding: 2px 4px; text-align: left; color: var(--vscode-descriptionForeground); }
  button.fold:hover { background: transparent; color: var(--vscode-foreground); }
  button.fold:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
  .chev { flex: none; width: 6px; height: 6px; margin: 0 4px 0 2px; border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg) translate(-1px, -1px); transition: transform .1s; }
  .folded .chev { transform: rotate(-45deg); }
  .count { opacity: .8; }
  .folded #list, .folded #empty, .folded #filterbar, #cps.folded #cpList { display: none !important; }
  /* The filter, like VS Code's "files to include" box, with a toggle for files outside the workspace. */
  #filterbar { display: flex; align-items: center; gap: 4px; padding: 0 6px 4px; }
  #filter { flex: 1; min-width: 0; font: inherit; padding: 2px 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent); border-radius: 3px; outline: none; }
  #filter:focus { border-color: var(--vscode-focusBorder); }
  #filter::placeholder { color: var(--vscode-input-placeholderForeground); }
  button.opt { flex: none; padding: 1px 6px; font-size: .9em; border: 1px solid transparent; color: var(--vscode-descriptionForeground); }
  button.opt[aria-pressed="true"] { color: var(--vscode-inputOption-activeForeground, var(--vscode-foreground));
    background: var(--vscode-inputOption-activeBackground, rgba(128,128,128,.25)); border-color: var(--vscode-inputOption-activeBorder, transparent); }
  button.opt:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
  button { font: inherit; color: var(--vscode-foreground); background: transparent; border: none; border-radius: 4px; padding: 2px 8px; cursor: pointer; }
  button:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,.2)); }
  button:disabled { opacity: .45; cursor: default; background: transparent; }
  /* Like Cursor: Undo All and Keep All are plain text, Review a grey pill. */
  button.primary { background: color-mix(in srgb, var(--vscode-foreground) 16%, transparent); }
  button.primary:hover { background: color-mix(in srgb, var(--vscode-foreground) 26%, transparent); }
  button.primary:disabled { background: transparent; }
  ul { list-style: none; margin: 0; padding: 2px 0 4px; max-height: none; }
  li { display: flex; align-items: center; gap: 6px; padding: 2px 8px 2px 10px; cursor: pointer; white-space: nowrap; line-height: 20px; }
  li:hover, li:focus { background: var(--vscode-list-hoverBackground); outline: none; }
  li:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  .icon { flex: none; width: 22px; text-align: center; font-size: 10px; font-weight: 700; letter-spacing: -.3px; }
  .name { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
  .add { color: var(--vscode-gitDecoration-addedResourceForeground, #73c991); }
  .del { color: var(--vscode-gitDecoration-deletedResourceForeground, #f14c4c); }
  .new { color: var(--vscode-descriptionForeground); font-size: .9em; }
  .spacer { flex: 1; }
  .rowbtns { display: none; gap: 2px; }
  li:hover .rowbtns, li:focus-within .rowbtns { display: flex; }
  .rowbtns button { padding: 0 6px; font-size: .9em; }
  .empty { padding: 8px 10px 10px; color: var(--vscode-descriptionForeground); }
  .ts { color: #3178c6; } .js { color: #cbb73f; } .react { color: #4fc1ff; } .py { color: #4b8bbe; }
  .cpp { color: #9b6bdf; } .c { color: #519aba; } .md { color: #519aba; } .json { color: #cbcb41; }
  .conf { color: #a074c4; } .css { color: #42a5f5; } .html { color: #e44d26; } .rs { color: #dea584; }
  .go { color: #00add8; } .sh { color: #89e051; } .cmake { color: #6d8086; } .docker { color: #2496ed; }
  .kicad { color: #d4a72c; } .plain { color: var(--vscode-descriptionForeground); }
  /* Checkpoints: one row per message, like Cursor's "Restore checkpoint". */
  #cps { margin: 10px 8px 6px; }
  #cps h2 { display: flex; align-items: center; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .4px; margin: 0 0 2px 0; color: var(--vscode-descriptionForeground); }
  #cps li { padding-left: 4px; }
  .cp-agent { flex: none; width: 16px; text-align: center; font-size: 10px; font-weight: 700; color: var(--vscode-descriptionForeground); }
  .cp-meta { flex: none; color: var(--vscode-descriptionForeground); font-size: .9em; }
  li.undone .name { text-decoration: line-through; opacity: .6; }
  li:hover .cp-meta, li:focus-within .cp-meta { display: none; }
  /* A checkpoint unfolds into the files its message changed; each opens that message's diff, read-only. */
  #cps li.cp .chev { margin: 0 2px 0 2px; }
  #cps li.cp:not(.open) .chev { transform: rotate(-45deg); }
  #cps li.cpfiles { display: block; padding: 0; cursor: default; }
  #cps li.cpfiles:hover { background: transparent; }
  #cps li.cpfiles ul { padding: 0 0 2px; }
  #cps li.cpfile { padding-left: 26px; }
  #cps li.cpfile.na { opacity: .55; }
  #cps .cpnote { padding: 2px 8px 4px 30px; color: var(--vscode-descriptionForeground); font-size: .9em; }
</style></head>
<body>
<div class="box" id="box">
  <header>
    <button class="fold" id="foldFiles" aria-expanded="true" aria-controls="list" title="Show or hide the changed files"><span class="chev"></span><span>Files</span><span class="count" id="fileCount"></span></button>
    <button id="undoAll" title="Undo every pending change in every file">Undo All</button>
    <button id="keepAll" title="Keep every pending change in every file">Keep All</button>
    <button id="review" class="primary" title="Open the next file to review">Review</button>
  </header>
  <div id="filterbar" hidden>
    <input id="filter" type="text" spellcheck="false" autocomplete="off" aria-label="Filter the changed files"
      placeholder="Filter: src/**, *.c, !test" title="Show only matching files. Commas separate terms, ! leaves matches out; a term with * ? [ { is a glob (src/** or *.{c,h}), any other is looked for in the path.">
    <button id="outside" class="opt" aria-pressed="true" hidden>Outside</button>
  </div>
  <ul id="list"></ul>
  <div class="empty" id="empty">No agent changes to review.</div>
</div>
<div id="cps" hidden>
  <h2><button class="fold" id="foldCps" aria-expanded="true" aria-controls="cpList" title="Show or hide the checkpoints"><span class="chev"></span><span>Checkpoints</span><span class="count" id="cpCount"></span></button><button id="redoRestore" hidden title="Put the files back as they were before the last restore">Redo Restore</button></h2>
  <ul id="cpList"></ul>
</div>
<script nonce="${nonce}">
(() => {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  $('undoAll').addEventListener('click', () => vscode.postMessage({ type: 'undoAll' }));
  $('keepAll').addEventListener('click', () => vscode.postMessage({ type: 'keepAll' }));
  $('review').addEventListener('click', () => vscode.postMessage({ type: 'review' }));
  $('redoRestore').addEventListener('click', () => vscode.postMessage({ type: 'redoRestore' }));
  // The filter is kept by the extension (per workspace); the box only sends what is typed.
  let filterTimer = null, filterSynced = false;
  $('filter').addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => vscode.postMessage({ type: 'filter', text: $('filter').value }), 150);
  });
  $('filter').addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('filter').value) { e.preventDefault(); $('filter').value = ''; clearTimeout(filterTimer); vscode.postMessage({ type: 'filter', text: '' }); }
  });
  $('outside').addEventListener('click', () => {
    vscode.postMessage({ type: 'hideOutside', value: $('outside').getAttribute('aria-pressed') === 'true' });
  });
  function renderFilter(f, shown) {
    f = f || { text: '', hideOutside: false, total: shown, outside: 0 };
    const filtered = shown < f.total;
    $('filterbar').hidden = !f.total && !f.text;
    if (!filterSynced || document.activeElement !== $('filter')) { $('filter').value = f.text; filterSynced = true; }
    $('outside').hidden = !f.outside;
    $('outside').setAttribute('aria-pressed', String(!f.hideOutside));
    $('outside').textContent = 'Outside ' + f.outside;
    $('outside').title = (f.hideOutside ? 'Show' : 'Hide') + ' the ' + f.outside + ' file' + (f.outside === 1 ? '' : 's') + ' outside the workspace (worktrees, temp folders)';
    $('fileCount').textContent = filtered ? shown + ' of ' + f.total : (shown ? String(shown) : '');
    $('empty').textContent = filtered ? 'No files match the filter.' : 'No agent changes to review.';
    const scope = filtered ? 'the ' + shown + ' file' + (shown === 1 ? '' : 's') + ' shown' : 'every file';
    $('undoAll').title = 'Undo every pending change in ' + scope;
    $('keepAll').title = 'Keep every pending change in ' + scope;
  }
  // Folding: kept in the view's state, so it survives the panel being hidden and VS Code restarting.
  const saved = vscode.getState() || {};
  const folded = { files: !!saved.filesFolded, cps: !!saved.cpsFolded };
  const applyFold = () => {
    $('box').classList.toggle('folded', folded.files);
    $('cps').classList.toggle('folded', folded.cps);
    $('foldFiles').setAttribute('aria-expanded', String(!folded.files));
    $('foldCps').setAttribute('aria-expanded', String(!folded.cps));
    vscode.setState({ ...(vscode.getState() || {}), filesFolded: folded.files, cpsFolded: folded.cps });
  };
  $('foldFiles').addEventListener('click', () => { folded.files = !folded.files; applyFold(); });
  $('foldCps').addEventListener('click', () => { folded.cps = !folded.cps; applyFold(); });
  applyFold();
  const ago = (at) => {
    const s = Math.max(0, (Date.now() - at) / 1000);
    if (s < 60) return 'now';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h';
    return Math.floor(s / 86400) + 'd';
  };
  // Unfolded checkpoints (kept like the folding) and the files the extension sent for each.
  const cpOpen = new Set(Array.isArray(saved.cpOpen) ? saved.cpOpen.filter((x) => typeof x === 'string').slice(0, 50) : []);
  const cpFiles = new Map();
  let lastCheckpoints = null;
  const saveCpOpen = () => vscode.setState({ ...(vscode.getState() || {}), cpOpen: [...cpOpen] });
  function toggleCp(id) {
    if (cpOpen.has(id)) cpOpen.delete(id); else { cpOpen.add(id); vscode.postMessage({ type: 'cpFiles', id }); }
    saveCpOpen();
    renderCheckpoints(lastCheckpoints);
  }
  function cpFileRow(cp, f) {
    const li = el('li', 'cpfile' + (f.available ? '' : ' na'));
    li.tabIndex = 0;
    li.title = f.rel + (f.available ? '\\nWhat this message changed (read-only)' : '\\nNot saved: a message from before this version, or a file too large');
    li.append(el('span', 'icon ' + f.icon.cls, f.icon.label), el('span', 'name', f.name));
    if (f.created) li.append(el('span', 'new', 'new'));
    if (f.deleted) li.append(el('span', 'new', 'deleted'));
    if (f.where) li.append(el('span', 'new', f.where));
    if (f.added) li.append(el('span', 'add', '+' + f.added));
    if (f.removed) li.append(el('span', 'del', '-' + f.removed));
    const open = () => vscode.postMessage({ type: 'openCpFile', id: cp.id, path: f.path });
    li.addEventListener('click', open);
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    return li;
  }
  function renderCheckpoints(c) {
    lastCheckpoints = c;
    const list = c && Array.isArray(c.list) ? c.list : [];
    $('cps').hidden = !list.length && !(c && c.redo);
    $('redoRestore').hidden = !(c && c.redo);
    $('cpCount').textContent = list.length ? String(list.length) : '';
    const ul = $('cpList');
    ul.replaceChildren();
    for (const cp of list) {
      const open = cpOpen.has(cp.id);
      const li = el('li', 'cp' + (open ? ' open' : '') + (cp.undone ? ' undone' : ''));
      li.tabIndex = 0;
      li.setAttribute('aria-expanded', String(open));
      li.addEventListener('click', () => toggleCp(cp.id));
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === li) toggleCp(cp.id); });
      li.title = cp.prompt + '\\n' + cp.agent + ' · ' + cp.files + ' file' + (cp.files === 1 ? '' : 's') + ' changed · ' + new Date(cp.at).toLocaleString()
        + (cp.undone ? '\\nUndone by the last restore' : '');
      li.append(el('span', 'chev'), el('span', 'cp-agent', cp.agent === 'Codex' ? 'X' : 'C'), el('span', 'name', cp.prompt), el('span', 'spacer'),
        el('span', 'cp-meta', cp.files + ' · ' + ago(cp.at)));
      const btns = el('span', 'rowbtns');
      const restore = el('button', '', 'Restore');
      restore.title = 'Put every file back to how it was before this message';
      restore.addEventListener('click', (e) => { e.stopPropagation(); vscode.postMessage({ type: 'restoreCheckpoint', id: cp.id }); });
      btns.append(restore);
      li.append(btns);
      ul.append(li);
      if (!open) continue;
      const sub = el('li', 'cpfiles');
      const files = cpFiles.get(cp.id);
      if (!files) sub.append(el('div', 'cpnote', 'Loading…'));
      else if (!files.length) sub.append(el('div', 'cpnote', 'No files to show.'));
      else { const fl = el('ul'); for (const f of files) fl.append(cpFileRow(cp, f)); sub.append(fl); }
      ul.append(sub);
    }
  }
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  function render(files) {
    for (const id of ['undoAll', 'keepAll', 'review']) $(id).disabled = !files.length;
    $('empty').style.display = files.length ? 'none' : 'block';
    $('fileCount').textContent = files.length ? String(files.length) : '';
    const list = $('list');
    list.replaceChildren();
    for (const f of files) {
      const li = el('li');
      li.tabIndex = 0;
      li.title = f.rel;
      const icon = el('span', 'icon ' + f.icon.cls, f.icon.label);
      li.append(icon, el('span', 'name', f.name));
      if (f.created) li.append(el('span', 'new', 'new'));
      if (f.where) li.append(el('span', 'new', f.where));
      if (f.added) li.append(el('span', 'add', '+' + f.added));
      if (f.removed) li.append(el('span', 'del', '-' + f.removed));
      li.append(el('span', 'spacer'));
      const btns = el('span', 'rowbtns');
      const undo = el('button', '', 'Undo'); undo.title = 'Undo every change in this file';
      const keep = el('button', '', 'Keep'); keep.title = 'Keep every change in this file';
      undo.addEventListener('click', (e) => { e.stopPropagation(); vscode.postMessage({ type: 'undo', path: f.path }); });
      keep.addEventListener('click', (e) => { e.stopPropagation(); vscode.postMessage({ type: 'keep', path: f.path }); });
      btns.append(undo, keep);
      li.append(btns);
      li.addEventListener('click', () => vscode.postMessage({ type: 'open', path: f.path }));
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter') vscode.postMessage({ type: 'open', path: f.path }); });
      list.append(li);
    }
  }
  // Like in the editor: Ctrl+Z / Ctrl+Shift+Z (Cmd on Mac) take back / redo the newest Keep / Undo decision.
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.target === $('filter')) return; // the box has its own undo
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); vscode.postMessage({ type: 'takeBack' }); }
    else if ((k === 'z' && e.shiftKey) || (k === 'y' && !e.shiftKey)) { e.preventDefault(); e.stopPropagation(); vscode.postMessage({ type: 'redoDecision' }); }
  }, true);
  window.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'cpFiles' && typeof e.data.id === 'string' && Array.isArray(e.data.files)) {
      cpFiles.set(e.data.id, e.data.files);
      if (cpOpen.has(e.data.id)) renderCheckpoints(lastCheckpoints);
      return;
    }
    if (!e.data || e.data.type !== 'state' || !Array.isArray(e.data.files)) return;
    render(e.data.files);
    renderFilter(e.data.filter, e.data.files.length);
    renderCheckpoints(e.data.checkpoints);
    // The files of an unfolded checkpoint can change while its message runs: ask again.
    const shown = new Set(((e.data.checkpoints && e.data.checkpoints.list) || []).map((cp) => cp.id));
    for (const id of cpOpen) if (shown.has(id)) vscode.postMessage({ type: 'cpFiles', id });
  });
  vscode.postMessage({ type: 'ready' });
})();
</script>
</body></html>`;
}

module.exports = { html, iconFor, displayNames };
