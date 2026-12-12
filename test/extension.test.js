'use strict';
// Loads extension.js against a minimal stand-in for the VS Code API: activation must not throw, must not
// touch the agents' settings, and Reject must never write outside the workspace.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const { sandbox } = require('./helpers');
const home = sandbox();

const workspace = path.join(home, 'ws');
const configValues = {};
const outside = path.join(home, 'elsewhere');
fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(outside, { recursive: true });

const calls = { info: [], warn: [], opened: [], commands: new Map(), configUpdates: [], executed: [] };
let refuseSettings = false;
let warnAnswer;
let infoAnswer;
const disposable = { dispose() {} };
const event = () => () => disposable;
class EventEmitter { constructor() { this.event = event(); } fire() {} dispose() {} }
class Range { constructor(a, b, c, d) { if (typeof a === 'object') Object.assign(this, { start: a, end: b }); else Object.assign(this, { start: { line: a, character: b }, end: { line: c, character: d } }); } }
// with() keeps the path and takes a new scheme / query, like VS Code's (fsPath is the path whatever the scheme).
const uriWith = function (ch) { const u = { ...this, ...ch }; u.toString = () => `${u.scheme}://${u.fsPath}${u.query ? '?' + u.query : ''}`; return u; };
const Uri = { file: (p) => ({ scheme: 'file', fsPath: p, query: '', with: uriWith, toString: () => `file://${p}` }), parse: (s) => ({ scheme: s.split(':')[0], fsPath: '', with() { return this; } }) };
const statusItems = [];
const item = () => { const it = { text: '', shown: false, show() { this.shown = true; }, hide() { this.shown = false; }, dispose() {} }; statusItems.push(it); return it; };
const vscode = {
  EventEmitter, Range, Uri,
  Position: class { constructor(l, c) { this.line = l; this.character = c; } },
  ThemeColor: class {}, Hover: class { constructor(contents, range) { this.contents = contents; this.range = range; } }, CodeLens: class { constructor(range, command) { this.range = range; this.command = command; } }, TreeItem: class {}, WorkspaceEdit: class { replace() {} },
  MarkdownString: class { appendMarkdown() { return this; } appendCodeblock() { return this; } },
  TabInputText: class {}, TabInputTextDiff: class {}, Selection: class { constructor(a, b) { this.active = a; this.anchor = b; } },
  TextEditorRevealType: { InCenter: 2, InCenterIfOutsideViewport: 1 },
  OverviewRulerLane: { Left: 1 }, StatusBarAlignment: { Left: 1 }, ConfigurationTarget: { Global: 1 },
  CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 }, CommentMode: { Preview: 1 },
  TextDocumentChangeReason: { Undo: 1, Redo: 2 }, TreeItemCollapsibleState: { None: 0, Expanded: 2 },
  workspace: {
    workspaceFolders: [{ uri: Uri.file(workspace) }],
    asRelativePath: (p) => path.relative(workspace, typeof p === 'string' ? p : p.fsPath),
    textDocuments: [],
    getConfiguration: () => ({ get: (k, d) => (k in configValues ? configValues[k] : d), update: (...a) => { calls.configUpdates.push(a); return refuseSettings ? Promise.reject(new Error('not a registered configuration')) : Promise.resolve(); } }),
    onDidChangeTextDocument: event(), onWillSaveTextDocument: (fn) => { calls.willSave = fn; return disposable; }, onDidOpenTextDocument: event(), onDidCloseTextDocument: event(), onDidChangeConfiguration: event(),
    registerTextDocumentContentProvider: (scheme, provider) => { (calls.providers = calls.providers || {})[scheme] = provider; return disposable; },
    openTextDocument: (uri) => { calls.opened.push(uri.fsPath); return Promise.resolve({ uri, getText: () => fs.readFileSync(uri.fsPath, 'utf8'), positionAt: (o) => ({ offset: o }), save: () => Promise.resolve(true) }); },
    applyEdit: () => Promise.resolve(false),
    fs: { delete: (uri) => { calls.opened.push('delete:' + uri.fsPath); return Promise.resolve(); },
      writeFile: (uri, bytes) => { fs.writeFileSync(uri.fsPath, bytes); calls.opened.push('write:' + uri.fsPath); return Promise.resolve(); } },
  },
  window: {
    activeTextEditor: undefined, visibleTextEditors: [],
    createTextEditorDecorationType: (options) => ({ options, dispose() {} }), createStatusBarItem: item,
    createTreeView: () => ({ dispose() {}, onDidChangeVisibility: event(), reveal() {} }),
    registerWebviewViewProvider: (id, provider) => { calls.panelProvider = provider; return disposable; },
    showInformationMessage: (m) => { calls.info.push(m); const a = infoAnswer; infoAnswer = undefined; return Promise.resolve(a); },
    showWarningMessage: (m) => { calls.warn.push(m); return Promise.resolve(warnAnswer); },
    showQuickPick: () => Promise.resolve(undefined), setStatusBarMessage: () => disposable,
    onDidChangeTextEditorSelection: event(), onDidChangeVisibleTextEditors: (fn) => { calls.visibleChanged = fn; return disposable; }, onDidChangeActiveTextEditor: event(),
    tabGroups: { all: [], activeTabGroup: { viewColumn: 1, tabs: [] }, onDidChangeTabs: event(), close: () => Promise.resolve() },
  },
  comments: { createCommentController: () => ({ dispose() {}, createCommentThread: () => ({ dispose() {} }) }) },
  languages: { registerCodeLensProvider: (sel, provider) => { calls.lenses = provider; return disposable; }, registerHoverProvider: (sel, provider) => { calls.hover = provider; return disposable; } },
  commands: {
    registerCommand: (id, fn) => { calls.commands.set(id, fn); return disposable; },
    executeCommand: (...a) => { calls.executed.push(a); return Promise.resolve(); }, getCommands: () => Promise.resolve([]),
  },
  extensions: { getExtension: () => undefined, onDidChange: (fn) => { calls.extensionsChanged = fn; return { dispose() {} }; } },
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) { return request === 'vscode' ? 'vscode' : resolve.call(this, request, ...rest); };
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscode };

const store = require('../lib/store');
const ext = require('../extension');
const workspaceValues = new Map();
const context = { subscriptions: [], globalState: { get: () => undefined, update: () => Promise.resolve() },
  workspaceState: { get: (k, d) => (workspaceValues.has(k) ? workspaceValues.get(k) : d), update: (k, v) => { workspaceValues.set(k, v); return Promise.resolve(); } } };

test('activation writes nothing to agent settings or global VS Code settings', async () => {
  ext.activate(context);
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(!fs.existsSync(path.join(home, '.claude')), 'no ~/.claude');
  assert.ok(!fs.existsSync(path.join(home, '.codex')), 'no ~/.codex');
  assert.ok(!fs.existsSync(path.join(home, '.agent-change-review', 'hook')), 'no hook copy');
  // Neither agent found: both are offered, rather than staying silently idle.
  assert.ok(calls.info.some((m) => /set up review for Claude Code and Codex\?/.test(m)), 'setup offered instead');
  assert.deepStrictEqual(calls.configUpdates, []);
  assert.ok(calls.commands.has('agentReview.setUpHooks') && calls.commands.has('agentReview.removeHooks'));
});

test('an agent found later is offered alone, and set up in one click', { skip: process.platform === 'win32' }, async () => {
  fs.mkdirSync(path.join(home, '.codex'));
  calls.info.length = 0;
  infoAnswer = 'Set Up';
  await calls.extensionsChanged();
  assert.match(calls.info[0], /set up review for Codex\? .*~\/\.codex\/hooks\.json, backed up first/);
  const hooks = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')).hooks;
  assert.ok(hooks.UserPromptSubmit && hooks.PreToolUse, 'set up without another dialog');
  assert.match(calls.info[1], /set up for Codex\. To start recording, restart Codex/);
  assert.ok(!fs.existsSync(path.join(home, '.claude')), 'Claude Code (not found) left alone');
  require('../hook/codex/setup').uninstall();
  fs.rmSync(path.join(home, '.codex'), { recursive: true, force: true });
});

test('Reject All leaves alone files outside the workspace that no session working here changed', async () => {
  const inside = path.join(workspace, 'a.txt');
  const out = path.join(outside, 'b.txt');
  for (const [f, session] of [[inside, 's'], [out, 'stranger']]) {
    fs.writeFileSync(f, 'old\n');
    store.capture(f, session);
    fs.writeFileSync(f, 'new\n');
  }
  calls.commands.get('agentReview.refresh')();
  warnAnswer = 'Undo All';
  await calls.commands.get('agentReview.rejectAll')();
  assert.ok(calls.opened.includes(inside), 'the workspace file was reverted (through the editor)');
  assert.ok(!calls.opened.includes(out), 'the outside file was not');
  assert.strictEqual(fs.readFileSync(out, 'utf8'), 'new\n');
  // Even when another extension calls the command with an outside path directly.
  await calls.commands.get('agentReview.rejectFile')({ fsPath: out });
  assert.strictEqual(fs.readFileSync(out, 'utf8'), 'new\n');
  assert.ok(calls.warn.some((m) => /outside this window's workspace/.test(m)));
});

test('like Cursor: files a session working here changed in a worktree or temp folder are listed and can be undone', async () => {
  const tree = path.join(outside, 'repo', '.claude', 'worktrees', 'fix-bug');
  fs.mkdirSync(tree, { recursive: true });
  const mine = path.join(tree, 'main.c');
  const theirs = path.join(outside, 'theirs.txt');
  for (const [f, session] of [[mine, 's'], [theirs, 'stranger']]) {
    fs.writeFileSync(f, 'old\n');
    store.capture(f, session);
    fs.writeFileSync(f, 'new\n');
  }
  const inside = path.join(workspace, 'w.txt'); // makes 's' a session of this window
  fs.writeFileSync(inside, 'x\n'); store.capture(inside, 's'); fs.writeFileSync(inside, 'y\n');

  const posted = [];
  let onMessage;
  calls.panelProvider.resolveWebviewView({
    webview: { options: {}, html: '', onDidReceiveMessage: (fn) => { onMessage = fn; return disposable; }, postMessage: (m) => { posted.push(m); return Promise.resolve(true); } },
    onDidChangeVisibility: event(), onDidDispose: event(), visible: true, badge: undefined,
  });
  calls.commands.get('agentReview.refresh')();
  await onMessage({ type: 'ready' });
  const rows = posted.filter((m) => m.type === 'state').pop().files;
  const row = rows.find((f) => f.path === mine);
  assert.ok(row, 'the worktree file is listed');
  assert.strictEqual(row.where, 'worktree fix-bug');
  assert.ok(!rows.some((f) => f.path === theirs), 'another session\'s file is not');
  assert.strictEqual(rows.find((f) => f.path === inside).where, '');

  calls.opened.length = 0;
  warnAnswer = 'Undo All';
  await calls.commands.get('agentReview.rejectAll')();
  assert.ok(calls.opened.includes(mine), 'the worktree file was put back');
  assert.ok(!calls.opened.includes(theirs));
  assert.strictEqual(fs.readFileSync(theirs, 'utf8'), 'new\n');

  // Turned off, only the workspace counts again.
  fs.writeFileSync(mine, 'old\n'); store.capture(mine, 's'); fs.writeFileSync(mine, 'newer\n');
  configValues.includeOutsideWorkspace = false;
  try {
    calls.commands.get('agentReview.refresh')();
    await onMessage({ type: 'ready' });
    assert.ok(!posted.filter((m) => m.type === 'state').pop().files.some((f) => f.path === mine));
    await calls.commands.get('agentReview.rejectFile')({ fsPath: mine });
    assert.strictEqual(fs.readFileSync(mine, 'utf8'), 'newer\n');
  } finally { delete configValues.includeOutsideWorkspace; }

  // The worktree is removed (merged): its files leave the list instead of showing as deleted, and Undo All
  // won't bring one back into a folder that's gone.
  calls.commands.get('agentReview.refresh')();
  await onMessage({ type: 'ready' });
  assert.ok(posted.filter((m) => m.type === 'state').pop().files.some((f) => f.path === mine), 'listed again');
  fs.rmSync(tree, { recursive: true });
  calls.commands.get('agentReview.refresh')();
  await onMessage({ type: 'ready' });
  assert.ok(!posted.filter((m) => m.type === 'state').pop().files.some((f) => f.path === mine), 'gone with its worktree');
  assert.strictEqual(store.read(mine), null, 'its record is dropped');
  await calls.commands.get('agentReview.rejectAll')();
  assert.ok(!fs.existsSync(tree), 'the worktree is not brought back');
});

test('a rewind to an unreviewed moment brings its diffs back; agent edits are never taken for one', async () => {
  const w = path.join(workspace, 'r.js');
  const note = () => store.rememberFile(w);
  const quiet = () => { const r = store.read(w); store.write({ ...r, agentAt: 0 }); };
  fs.writeFileSync(w, 'A\n'); store.capture(w, 's');
  fs.writeFileSync(w, 'B\n'); note(); // prompt 1, not reviewed
  store.capture(w, 's'); fs.writeFileSync(w, 'C\n'); note(); // prompt 2
  store.resolve(w, 'C\n'); note(); quiet(); // user accepts everything
  fs.writeFileSync(w, 'B\n'); // Claude Code rewinds to before prompt 2
  calls.commands.get('agentReview.refresh')();
  let r = store.read(w);
  assert.deepStrictEqual({ base: r.text, resolved: !!r.resolved }, { base: 'A\n', resolved: false }, 'A -> B pending again');

  // The same kind of change while an agent is editing the file is the agent's, not a rewind.
  store.capture(w, 's'); // stamps agentAt
  fs.writeFileSync(w, 'C\n');
  calls.commands.get('agentReview.refresh')();
  r = store.read(w);
  assert.deepStrictEqual({ base: r.text, resolved: !!r.resolved }, { base: 'A\n', resolved: false }, 'unchanged');
});

test('the files panel: Cursor-style rows, safe names, and only messages about files under review', async () => {
  const posted = [];
  let onMessage;
  const view = {
    webview: { options: {}, html: '', onDidReceiveMessage: (fn) => { onMessage = fn; return disposable; }, postMessage: (m) => { posted.push(m); return Promise.resolve(true); } },
    onDidChangeVisibility: event(), onDidDispose: event(), visible: true, badge: undefined,
  };
  calls.panelProvider.resolveWebviewView(view);
  assert.match(view.webview.html, /Content-Security-Policy" content="default-src 'none'; style-src 'nonce-[^']+'; script-src 'nonce-[^']+';"/);
  assert.ok(!/https?:/.test(view.webview.html.replace(/http-equiv/g, '')), 'no remote resources');
  assert.strictEqual(view.webview.options.enableCommandUris, false);
  // Both lists fold like a dropdown, and say so to screen readers.
  for (const id of ['foldFiles', 'foldCps']) assert.match(view.webview.html, new RegExp(`id="${id}" aria-expanded="true"`));
  assert.match(view.webview.html, /vscode\.setState\(/, 'folded or not is remembered');
  // A file whose name is HTML: it travels as data (rendered with textContent), never as markup.
  const evil = path.join(workspace, '<img src=x onerror=alert(1)>.js');
  fs.writeFileSync(evil, 'a\n'); store.capture(evil, 's'); fs.writeFileSync(evil, 'a\nb\nc\n');
  calls.commands.get('agentReview.refresh')();
  await onMessage({ type: 'ready' });
  const state = posted.pop();
  const row = state.files.find((f) => f.path === evil);
  assert.ok(row, 'listed');
  assert.deepStrictEqual({ added: row.added, removed: row.removed, icon: row.icon.label }, { added: 2, removed: 0, icon: 'JS' });
  assert.ok(!view.webview.html.includes('onerror'), 'names are not baked into the page');
  // Messages naming a file outside the review list do nothing.
  const victim = path.join(outside, 'victim.txt');
  fs.writeFileSync(victim, 'keep me\n');
  warnAnswer = 'Delete';
  await onMessage({ type: 'undo', path: victim });
  await onMessage({ type: 'open', path: '/etc/passwd' });
  await onMessage({ type: 'nonsense' });
  await onMessage(null);
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'keep me\n');
  assert.ok(view.badge && view.badge.value >= 1, 'badge shows the file count');
  // Ctrl+Z in the panel takes back the newest decision (here: none yet, so it must just do nothing).
  await onMessage({ type: 'takeBack' });
  await onMessage({ type: 'redoDecision' });
  assert.match(view.webview.html, /type: 'takeBack'/);
  // Clicking a row opens the review diff, even when VS Code refuses to write a diff-editor setting.
  refuseSettings = true;
  calls.executed.length = 0;
  try { await onMessage({ type: 'open', path: evil }); } finally { refuseSettings = false; }
  const diff = calls.executed.find((c) => c[0] === 'vscode.diff');
  assert.ok(diff, 'the review diff opened');
  assert.strictEqual(diff[2].fsPath, evil);
  // Opened normally: one column, one column of line numbers, no wide strip by the scrollbar, links on.
  calls.configUpdates.length = 0;
  await onMessage({ type: 'open', path: evil });
  const written = Object.fromEntries(calls.configUpdates.filter((u) => u.length === 3 && typeof u[0] === 'string' && !u[0].includes('.')).map((u) => [u[0], u[1]]));
  assert.deepStrictEqual(written, { renderSideBySide: false, codeLens: true, hideOriginalLineNumbers: true, renderOverviewRuler: false, renderGutterMenu: false, lineDecorationsWidth: 26 });
  // VS Code reads those last two but does not list them, so the extension registers them (or writing fails).
  const props = require('../package.json').contributes.configuration.properties;
  assert.ok(props['diffEditor.hideOriginalLineNumbers'] && props['diffEditor.renderOverviewRuler'] && props['diffEditor.lineDecorationsWidth']);
  assert.strictEqual(props['diffEditor.hideOriginalLineNumbers'].default, false, 'VS Code\'s own default; only forceInlineDiff turns it on');
  assert.strictEqual(props['diffEditor.renderOverviewRuler'].default, true);
});

test('like Cursor: Undo / Keep under each change, the file buttons in the title bar, the counts in the status bar', async () => {
  const a = path.join(workspace, 'bar-a.js');
  const b = path.join(workspace, 'bar-b.js');
  for (const f of [a, b]) { fs.writeFileSync(f, '1\n2\n3\n4\n5\n6\n'); store.capture(f, 's'); fs.writeFileSync(f, 'one\n2\n3\n4\n5\nsix\n'); }
  calls.commands.get('agentReview.refresh')();
  const text = fs.readFileSync(b, 'utf8').split('\n');
  const doc = { uri: Uri.file(b), lineCount: text.length, lineAt: (i) => ({ range: { end: { character: text[i].length } } }), getText: () => text.join('\n'), isDirty: false, version: 1 };
  const lenses = calls.lenses.provideCodeLenses(doc);
  // No row at the top of the file: only "Undo Ctrl+N · Keep Ctrl+Y" on the line after each change.
  assert.deepStrictEqual(lenses.map((l) => [l.range.start.line, l.command.title]),
    [[1, '$(discard) Undo Ctrl+N'], [1, '$(check) Keep Ctrl+Y'], [6, '$(discard) Undo Ctrl+N'], [6, '$(check) Keep Ctrl+Y']]);
  // Title bar: ‹ › Undo File Keep File (and Review in the plain editor). VS Code shows 7 extension buttons
  // at most and Claude Code adds 2, so ours must stay at 5 or Keep File drops into the … menu.
  const menu = require('../package.json').contributes.menus['editor/title'].filter((m) => /agentReview\.(hasHunks|canGoFile)/.test(m.when));
  assert.deepStrictEqual(menu.map((m) => m.command.split('.')[1]), ['previousFile', 'nextFile', 'undoFileButton', 'keepFileButton', 'compare']);
  // Status bar: where you are.
  vscode.window.activeTextEditor = { document: doc, selection: { active: { line: 5 } }, viewColumn: 1 };
  try {
    calls.commands.get('agentReview.refresh')();
    const pos = statusItems.find((it) => it.shown && /^Change /.test(it.text));
    assert.ok(pos, statusItems.map((it) => it.text).join(' | '));
    assert.match(pos.text, /^Change 2 of 2 · File \d+ of \d+$/);
  } finally {
    vscode.window.activeTextEditor = undefined;
  }
});

test('Ctrl+Z takes back a Keep File and Ctrl+Shift+Z redoes it', async () => {
  const f = path.join(workspace, 'redo.js');
  fs.writeFileSync(f, 'a\n'); store.capture(f, 's'); fs.writeFileSync(f, 'b\n');
  calls.commands.get('agentReview.refresh')();
  const doc = { uri: Uri.file(f), getText: () => fs.readFileSync(f, 'utf8'), isDirty: false, version: 1, languageId: 'javascript', lineCount: 2 };
  vscode.window.activeTextEditor = { document: doc, selection: { active: { line: 0 } } };
  try {
    await calls.commands.get('agentReview.acceptFile')({ fsPath: f });
    assert.strictEqual(store.read(f).resolved, true, 'kept');
    await calls.commands.get('agentReview.editorUndo')(); // Ctrl+Z
    assert.strictEqual(store.read(f).resolved, false, 'taken back: pending again');
    assert.strictEqual(store.read(f).text, 'a\n');
    await calls.commands.get('agentReview.editorRedo')(); // Ctrl+Shift+Z
    assert.strictEqual(store.read(f).resolved, true, 'redone: kept again');
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'b\n', 'the file itself never changed');
  } finally {
    vscode.window.activeTextEditor = undefined;
  }
});

test('display names follow Cursor: name alone, or folder/…/name when ambiguous', () => {
  const { displayNames } = require('../lib/filesView');
  assert.deepStrictEqual(displayNames(['a/x/roadmap.md', 'src/app.ts', 'b/y/roadmap.md', 'p/q/unit/CMakeLists.txt', 'p/q/protocol/CMakeLists.txt']),
    ['a/…/roadmap.md', 'app.ts', 'b/…/roadmap.md', '…/unit/CMakeLists.txt', '…/protocol/CMakeLists.txt']);
});

test.after(() => {
  ext.deactivate();
  for (const d of context.subscriptions) try { d.dispose(); } catch { /* stub */ }
  setTimeout(() => process.exit(0), 50).unref();
});

test('Cursor colours go under the current theme, never over the user\'s own, and come out cleanly', () => {
  const add = (cur, theme = 'Dark Modern', light = false) => ext._withCursorColors(cur, theme, light, true);
  const user = { 'editor.background': '#111111', '[Dark Modern]': { 'diffEditor.removedLineBackground': '#ff000080' }, '[Monokai]': { 'editorCodeLens.foreground': '#ffffff' } };
  const on = add(user);
  const block = on['[Dark Modern]'];
  assert.strictEqual(block['diffEditor.removedLineBackground'], '#ff000080', 'the user\'s colour wins');
  assert.strictEqual(block['diffEditor.insertedLineBackground'], '#3fb9503d');
  assert.strictEqual(block['editorCodeLens.foreground'], '#d4d4d4');
  assert.strictEqual(on['editor.background'], '#111111');
  assert.deepStrictEqual(on['[Monokai]'], user['[Monokai]'], 'other themes untouched');
  assert.strictEqual(add(on), null, 'applying twice changes nothing');
  assert.strictEqual(add({ 'diffEditor.insertedLineBackground': '#123456' })['[Dark Modern]']['diffEditor.insertedLineBackground'], undefined, 'a global colour of the user\'s wins too');
  assert.strictEqual(add({}, 'Light Modern', true)['[Light Modern]']['editorCodeLens.foreground'], '#3b3b3b');
  assert.strictEqual(ext._withCursorColors({}, undefined, false, true), null, 'no theme name, no write');
  const off = ext._withCursorColors(on, 'Dark Modern', false, false);
  assert.deepStrictEqual(off, user, 'turning it off gives back exactly what the user had');
  assert.strictEqual(ext._withCursorColors(user, 'Dark Modern', false, false), null);
  assert.deepStrictEqual(ext._withCursorColors(add({}), 'Dark Modern', false, false), {}, 'an empty theme block is removed');
});

test('a file with changes opened as a plain editor becomes its review at once, at the line it was opened at', async () => {
  const f = path.join(workspace, 'explorer.js');
  fs.writeFileSync(f, 'a\n'); store.capture(f, 's'); fs.writeFileSync(f, 'b\n');
  calls.opened.length = 0;
  calls.commands.get('agentReview.refresh')();
  await new Promise((r) => setImmediate(r));
  assert.ok(calls.opened.includes(f), 'preloaded as soon as it has changes');
  const input = new vscode.TabInputText(); input.uri = Uri.file(f);
  const tab = { input, isActive: true };
  const groups = vscode.window.tabGroups.all, visible = vscode.window.visibleTextEditors;
  vscode.window.tabGroups.all = [{ viewColumn: 1, isActive: true, tabs: [tab], activeTab: tab }];
  const at = (line, character, endCharacter = character) => ({ isEmpty: character === endCharacter, active: { line, character },
    start: { line, character }, end: { line, character: endCharacter } });
  const editor = { document: { uri: Uri.file(f), lineCount: 1, lineAt: () => ({ range: { end: { character: 1 } } }) }, viewColumn: 1, selection: at(0, 0), setDecorations() {} };
  calls.executed.length = 0;
  try {
    // The tab shows up before its editor: the swap waits for it (and the line it was opened at).
    calls.commands.get('agentReview.refresh')(); // schedules a sync, normally 200ms out
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(!calls.executed.some((c) => c[0] === 'vscode.diff'), 'waits for the editor');
    vscode.window.visibleTextEditors = [editor];
    calls.visibleChanged();
    await new Promise((r) => setTimeout(r, 15));
    let diff = calls.executed.find((c) => c[0] === 'vscode.diff');
    assert.ok(diff, 'swapped as soon as its editor is there, not at the next retry');
    assert.strictEqual(diff[2].fsPath, f);
    assert.strictEqual(diff[4].selection, undefined, 'opened at the top (Explorer): the review starts at its first change');

    // Opened at a line (a search result, Go to Definition): the review opens there, not at its first change.
    editor.selection = at(0, 1, 2);
    calls.executed.length = 0;
    calls.commands.get('agentReview.refresh')();
    await new Promise((r) => setTimeout(r, 40));
    diff = calls.executed.find((c) => c[0] === 'vscode.diff');
    assert.ok(diff);
    assert.deepStrictEqual([diff[4].selection.start, diff[4].selection.end], [{ line: 0, character: 1 }, { line: 0, character: 2 }]);
  } finally {
    vscode.window.tabGroups.all = groups;
    vscode.window.visibleTextEditors = visible;
  }
});

test('in a diff editor that is not ours (Source Control, Claude Code, a multi-file diff), our green is not painted over its own', async () => {
  const f = path.join(workspace, 'scm.c');
  fs.writeFileSync(f, 'a\n'); store.capture(f, 's'); fs.writeFileSync(f, 'a\nb\n');
  const painted = [];
  const doc = { uri: Uri.file(f), lineCount: 2, lineAt: (i) => ({ range: { end: { character: 1 } }, text: '' }), getText: () => 'a\nb\n', isDirty: false };
  const marks = [];
  // Like VS Code: the editor inside a diff tab has no viewColumn, only a tab's own editor has one.
  const editor = { document: doc, viewColumn: undefined, selection: null, revealRange() {},
    setDecorations: (type, ranges) => (type.options.backgroundColor || type.options.borderColor ? painted : marks).push(ranges.length) };
  const diff = new vscode.TabInputTextDiff();
  diff.original = { scheme: 'git', fsPath: f, toString: () => `git:${f}` };
  diff.modified = Uri.file(f);
  const tab = { input: diff, isActive: true };
  const groups = vscode.window.tabGroups.all, visible = vscode.window.visibleTextEditors;
  vscode.window.tabGroups.all = [{ viewColumn: 1, isActive: true, tabs: [tab], activeTab: tab }];
  vscode.window.visibleTextEditors = [editor];
  try {
    calls.commands.get('agentReview.refresh')();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(painted.length && painted.every((n) => n === 0), 'no green or red from us in their diff');
    assert.ok(marks.every((n) => n === 0), 'nor marks in its scrollbar');
    // Our own review diff: VS Code colours the lines, we only mark the changes in the scrollbar (its own
    // strip is off with forceInlineDiff).
    diff.original = { scheme: 'agentreview-base', fsPath: f, toString: () => `agentreview-base:${f}` };
    painted.length = 0; marks.length = 0;
    calls.commands.get('agentReview.refresh')();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(painted.length && painted.every((n) => n === 0), 'no second coat of green in our review');
    assert.ok(marks.some((n) => n > 0), 'the changes are marked in its scrollbar');
    diff.original = { scheme: 'git', fsPath: f, toString: () => `git:${f}` };
    // A multi-file diff (Source Control's "View All Changes", Claude Code's review): its editors belong to no
    // tab either, and no review of the file is in front.
    tab.input = new vscode.TabInputText(); tab.input.uri = Uri.file(path.join(workspace, 'other.txt'));
    painted.length = 0; marks.length = 0;
    calls.commands.get('agentReview.refresh')();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(painted.length && painted.every((n) => n === 0), 'none in a multi-file diff either');
    assert.ok(marks.every((n) => n === 0), 'nor marks');
    editor.viewColumn = 1;
    // The same file in a plain editor is coloured as usual.
    const plain = new vscode.TabInputText(); plain.uri = Uri.file(f);
    tab.input = plain;
    painted.length = 0;
    calls.commands.get('agentReview.refresh')();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(painted.some((n) => n > 0), 'coloured in a plain editor');
  } finally {
    vscode.window.tabGroups.all = groups;
    vscode.window.visibleTextEditors = visible;
  }
});

test('no Undo / Keep hover over the language\'s own while the links show; without them it highlights nothing', async () => {
  const f = path.join(workspace, 'hover.c');
  fs.writeFileSync(f, 'a\n'); store.capture(f, 's'); fs.writeFileSync(f, 'a\nb\nc\nd\n');
  calls.commands.get('agentReview.refresh')();
  const doc = { uri: Uri.file(f), lineCount: 4, languageId: 'c', lineAt: () => ({ range: { end: { character: 1 } } }) };
  const pos = new vscode.Position(2, 0);
  assert.strictEqual(calls.hover.provideHover(doc, pos), undefined, 'the links under the change are there: the language\'s own hover is left alone');
  configValues.codeLens = false; configValues.inlineBar = 'never';
  try {
    const hover = calls.hover.provideHover(doc, pos);
    assert.ok(hover, 'with no links and no bar, the hover stands in for them');
    assert.deepStrictEqual([hover.range.start, hover.range.end], [pos, pos], 'an empty range: no hover highlight over the lines');
  } finally { delete configValues.codeLens; delete configValues.inlineBar; }
});

test('the list filter and the Outside toggle decide what the list, the next-file arrows and Keep All see', async () => {
  const dir = path.join(workspace, 'flt');
  fs.mkdirSync(path.join(dir, 'gen'), { recursive: true });
  const a = path.join(dir, 'a.c'), b = path.join(dir, 'b.h'), g = path.join(dir, 'gen', 'g.c');
  const tree = path.join(outside, 'repo2', '.claude', 'worktrees', 'flt');
  fs.mkdirSync(tree, { recursive: true });
  const w = path.join(tree, 'w.c');
  for (const f of [a, b, g, w]) { fs.writeFileSync(f, 'old\n'); store.capture(f, 'flt'); fs.writeFileSync(f, 'new\n'); }

  const posted = [];
  let onMessage;
  calls.panelProvider.resolveWebviewView({
    webview: { options: {}, html: '', onDidReceiveMessage: (fn) => { onMessage = fn; return disposable; }, postMessage: (m) => { posted.push(m); return Promise.resolve(true); } },
    onDidChangeVisibility: event(), onDidDispose: event(), visible: true, badge: undefined,
  });
  const last = async () => { await new Promise((r) => setTimeout(r, 120)); return posted.filter((m) => m.type === 'state').pop(); };
  calls.commands.get('agentReview.refresh')();
  try {
    await onMessage({ type: 'filter', text: 'flt/**/*.c, !gen' });
    let st = await last();
    assert.deepStrictEqual(st.files.map((f) => f.path), [a], 'only flt/a.c: b.h is no .c, gen/ is left out, the worktree is not under flt/');
    assert.ok(st.filter.total > 1 && st.filter.text === 'flt/**/*.c, !gen');
    assert.strictEqual(workspaceValues.get('agentReview.filter'), 'flt/**/*.c, !gen', 'kept for this workspace');

    // The ‹ › file arrows only go to shown files.
    calls.executed.length = 0;
    await calls.commands.get('agentReview.nextFile')();
    const diffs = calls.executed.filter((c) => c[0] === 'vscode.diff').map((c) => c[2].fsPath);
    assert.deepStrictEqual(diffs, [a]);

    // Keep All keeps the shown files only.
    await onMessage({ type: 'keepAll' });
    assert.ok(store.read(a).resolved, 'the shown file is kept');
    assert.ok([b, g, w].every((f) => !store.read(f).resolved), 'the hidden ones stay under review');

    // The Outside toggle: worktree files show, then hide.
    await onMessage({ type: 'filter', text: '*.c' });
    st = await last();
    assert.ok(st.files.some((f) => f.path === w) && st.filter.outside >= 1);
    await onMessage({ type: 'hideOutside', value: true });
    st = await last();
    assert.ok(!st.files.some((f) => f.path === w), 'hidden by the toggle');
    assert.ok(st.files.some((f) => f.path === g));
    assert.strictEqual(st.filter.hideOutside, true);
  } finally {
    workspaceValues.clear();
    for (const f of [a, b, g, w]) store.remove(f);
    calls.commands.get('agentReview.refresh')();
  }
});

test('after Keep File, what you type in the review still open shows no difference (it is not a change to review)', async () => {
  const f = path.join(workspace, 'kept.c');
  fs.writeFileSync(f, 'a\n'); store.capture(f, 's'); fs.writeFileSync(f, 'a\nb\n');
  calls.commands.get('agentReview.refresh')();
  const base = () => calls.providers['agentreview-base'].provideTextDocumentContent(vscode.Uri.file(f).with({ scheme: 'agentreview-base' }));
  assert.strictEqual(base(), 'a\n', 'under review: the left side is the text before the change');
  await calls.commands.get('agentReview.acceptFile')({ fsPath: f });
  fs.writeFileSync(f, 'a\nb\nmine\n'); // typed by you afterwards
  calls.commands.get('agentReview.refresh')();
  assert.strictEqual(base(), 'a\nb\nmine\n', 'nothing to review: the left side is the file as it is, so no green');
  store.remove(f);
});

test('the Agent Changes list can sit under Claude Code\'s chat; every open copy stays up to date', async () => {
  const { views } = require('../package.json').contributes;
  const beside = views['claude-sidebar-secondary'][0];
  const bottom = views.agentReviewPanel[0];
  assert.strictEqual(beside.id, 'agentReview.changesBesideClaude');
  // Exactly one of the two shows: the conditions are each other's negation.
  // Under the chat only when Claude Code's chat is in the side bar; while it is an editor tab nothing shows
  // that container, so the list stays in the bottom panel.
  assert.strictEqual(beside.when, "config.agentReview.panelLocation == 'besideClaude' && config.claudeCode.preferredLocation == 'sidebar' && agentReview.hasClaudeCode && !claude-code:doesNotSupportSecondarySidebar");
  assert.strictEqual(bottom.when, "config.agentReview.panelLocation != 'besideClaude' || config.claudeCode.preferredLocation != 'sidebar' || !agentReview.hasClaudeCode || claude-code:doesNotSupportSecondarySidebar");
  const mk = (viewType) => {
    const posted = [];
    return { posted, view: { viewType, webview: { options: {}, html: '', onDidReceiveMessage: () => disposable, postMessage: (m) => { posted.push(m); return Promise.resolve(true); } }, onDidChangeVisibility: event(), onDidDispose: event(), visible: true, badge: undefined } };
  };
  const a = mk('agentReview.changesBesideClaude'), b = mk('agentReview.changes');
  calls.panelProvider.resolveWebviewView(a.view);
  calls.panelProvider.resolveWebviewView(b.view);
  calls.panelProvider.post();
  assert.ok(a.posted.some((m) => m.type === 'state') && b.posted.some((m) => m.type === 'state'), 'both copies get the list');
  assert.deepStrictEqual(a.view.badge, b.view.badge);
  // The file count is the title, like Cursor's "2 Files"; in the bottom panel it goes beside "Agent Changes".
  calls.commands.get('agentReview.refresh')();
  const n = a.view.badge.value;
  const count = `${n} File${n === 1 ? '' : 's'}`;
  assert.strictEqual(a.view.title, count);
  assert.deepStrictEqual([b.view.title, b.view.description], ['Agent Changes', count]);
  assert.ok(!/id="toggle"|collapsed/.test(a.view.webview.html), 'no fold toggle inside the list');
});

test('a rewind takes back the Keeps made since, also on files it did not touch; a save of yours does not', async () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const a = path.join(workspace, 'rw-a.js'); // Claude edits it in prompt 1 and prompt 2
  const b = path.join(workspace, 'rw-b.js'); // Claude edits it in prompt 1 only
  const note = (p) => store.rememberFile(p);
  const quiet = (p) => { const r = store.read(p); store.write({ ...r, agentAt: 0 }); };
  const st = (p) => { const r = store.read(p); return { base: r.text, resolved: !!r.resolved }; };
  for (const [p, t] of [[a, 'A0\n'], [b, 'B0\n']]) fs.writeFileSync(p, t);
  // Prompt 1: both files.
  store.capture(a, 's'); store.capture(b, 's'); await tick();
  fs.writeFileSync(a, 'A1\n'); note(a); fs.writeFileSync(b, 'B1\n'); note(b); await tick();
  // Prompt 2: a only.
  store.capture(a, 's'); await tick();
  fs.writeFileSync(a, 'A2\n'); note(a); await tick();
  // Keep All, after both prompts.
  store.resolve(a, 'A2\n'); note(a); store.resolve(b, 'B1\n'); note(b); quiet(a); quiet(b); await tick();
  assert.deepStrictEqual([st(a).resolved, st(b).resolved], [true, true]);
  // Claude Code rewinds one prompt: a goes back to A1; b's content is not touched.
  ext._forgetRewind(); // the earlier tests' rewinds were moments ago
  fs.writeFileSync(a, 'A1\n');
  calls.commands.get('agentReview.refresh')();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepStrictEqual(st(a), { base: 'A0\n', resolved: false }, 'a: A0 -> A1 pending again');
  assert.deepStrictEqual(st(b), { base: 'B0\n', resolved: false }, 'b: kept after the rewind point, so pending again');

  // Keep both again; then the user undoes their own typing in a and saves it back to an earlier content.
  store.resolve(a, 'A1\n'); note(a); store.resolve(b, 'B1\n'); note(b); quiet(a); quiet(b); await tick();
  fs.writeFileSync(a, 'A2\n'); note(a); await tick(); // user's own edit
  calls.willSave({ document: { uri: Uri.file(a) } });
  fs.writeFileSync(a, 'A1\n'); // saved back
  calls.commands.get('agentReview.refresh')();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepStrictEqual(st(b), { base: 'B1\n', resolved: true }, 'b keeps its decision: a save is not a rewind');
});

test('Keep / Undo are noted for the session that made the change; a decision taken back is not', async () => {
  const decisions = require('../lib/decisions');
  const f = path.join(workspace, 'told.js');
  fs.writeFileSync(f, 'a\nb\n'); store.capture(f, 'sess-1'); fs.writeFileSync(f, 'a\nB\n');
  store.capture(f, 'sess-2'); // a second session edits the same pending file
  calls.commands.get('agentReview.refresh')();
  // An Undo edits the file through the editor: let the stub's edit really write it (Range(start, end) of offsets).
  const [Edit, apply] = [vscode.WorkspaceEdit, vscode.workspace.applyEdit];
  let edit;
  vscode.WorkspaceEdit = class { replace(uri, range, text) { edit = { uri, from: range.start.offset, to: range.end.offset, text }; } };
  vscode.workspace.applyEdit = async () => { const t = fs.readFileSync(edit.uri.fsPath, 'utf8'); fs.writeFileSync(edit.uri.fsPath, t.slice(0, edit.from) + edit.text + t.slice(edit.to)); return true; };
  await calls.commands.get('agentReview.rejectFile')({ fsPath: f });
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'a\nb\n');
  const [undid] = decisions.pending('sess-1').filter((e) => e.path === f);
  assert.deepStrictEqual({ action: undid.action, hunks: undid.hunks }, { action: 'undid', hunks: [{ line: 2, theirs: ['B'], now: ['b'] }] });
  assert.ok(decisions.pending('sess-2').some((e) => e.id === undid.id), 'both sessions that edited it are told');
  assert.ok(!decisions.pending('sess-3').length, 'nobody else');
  // Ctrl+Z takes the Undo back before anyone was told: nothing to tell any more.
  const doc = { uri: Uri.file(f), getText: () => fs.readFileSync(f, 'utf8'), isDirty: false, version: 1, languageId: 'javascript', lineCount: 3 };
  vscode.window.activeTextEditor = { document: doc, selection: { active: { line: 0 } } };
  try {
    await calls.commands.get('agentReview.editorUndo')();
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'a\nB\n');
    assert.ok(!decisions.pending('sess-1').some((e) => e.path === f), 'taken back: forgotten');
    await calls.commands.get('agentReview.acceptFile')({ fsPath: f });
    const kept = decisions.pending('sess-1').filter((e) => e.path === f);
    assert.deepStrictEqual(kept.map((e) => [e.action, e.hunks]), [['kept', [{ line: 2 }]]]);
    assert.match(decisions.text(kept, workspace), /- told\.js: kept your change \(line 2\)\./);
  } finally {
    vscode.window.activeTextEditor = undefined;
    vscode.WorkspaceEdit = Edit; vscode.workspace.applyEdit = apply;
  }
});

test('Restore checkpoint puts every file back to before a message, shell changes included; Redo undoes it', async () => {
  const turns = require('../lib/turns');
  const decisions = require('../lib/decisions');
  const a = path.join(workspace, 'cp-a.js'); // edited
  const gen = path.join(workspace, 'cp-gen.txt'); // created by a command
  const old = path.join(workspace, 'cp-old.txt'); // deleted by a command
  fs.writeFileSync(a, 'A0\n'); fs.writeFileSync(old, 'OLD\n');
  turns.start('cs', 'claude', workspace, 'make it so');
  turns.noteBefore('cs', 'claude', a, 'A0\n', 'edit'); fs.writeFileSync(a, 'A1\n'); turns.noteAfter('cs', a, 'A1\n');
  turns.noteBefore('cs', 'claude', gen, null, 'shell'); fs.writeFileSync(gen, 'G\n'); turns.noteAfter('cs', gen, 'G\n');
  turns.noteBefore('cs', 'claude', old, 'OLD\n', 'shell'); fs.unlinkSync(old); turns.noteAfter('cs', old, null);

  const pickQuick = vscode.window.showQuickPick;
  vscode.window.showQuickPick = (items) => Promise.resolve(items.find((i) => i.label === 'make it so'));
  calls.warn.length = 0; calls.info.length = 0; calls.opened.length = 0;
  warnAnswer = 'Restore';
  await calls.commands.get('agentReview.restoreCheckpoint')();
  vscode.window.showQuickPick = pickQuick;
  assert.match(calls.warn[0], /Restore 3 files to how they were before “make it so”\?/);
  assert.strictEqual(fs.readFileSync(a, 'utf8'), 'A0\n');
  assert.strictEqual(fs.readFileSync(old, 'utf8'), 'OLD\n', 'deleted since: back');
  assert.ok(calls.opened.includes('delete:' + gen), 'created since: to the trash');
  assert.match(calls.info[0], /restored 3 files to before “make it so”/);
  const note = decisions.entries().find((e) => e.action === 'checkpoint');
  assert.deepStrictEqual(note.sessions, ['cs']);
  assert.match(decisions.text([note], workspace), /restored the files to how they were before your turn that began with "make it so"/);

  calls.opened.length = 0;
  await calls.commands.get('agentReview.redoRestore')();
  assert.strictEqual(fs.readFileSync(a, 'utf8'), 'A1\n');
  assert.strictEqual(fs.readFileSync(gen, 'utf8'), 'G\n');
  assert.ok(calls.opened.includes('delete:' + old));
  warnAnswer = undefined;
});

test('a checkpoint unfolds into the files its message changed, each opening that message\'s change alone, read-only', async () => {
  const turns = require('../lib/turns');
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const a = path.join(workspace, 'msg-a.c'), b = path.join(workspace, 'msg-b.c');
  turns.start('ms', 'claude', workspace, 'first message');
  await tick();
  turns.noteBefore('ms', 'claude', a, 'A0\n', 'edit'); fs.writeFileSync(a, 'A0\nA1\n'); turns.noteAfter('ms', a, 'A0\nA1\n');
  await tick();
  turns.start('ms', 'claude', workspace, 'second message');
  await tick();
  turns.noteBefore('ms', 'claude', a, 'A0\nA1\n', 'edit'); fs.writeFileSync(a, 'A2\nA1\n'); turns.noteAfter('ms', a, 'A2\nA1\n');
  turns.noteBefore('ms', 'claude', b, null, 'shell'); fs.writeFileSync(b, 'B\n'); turns.noteAfter('ms', b, 'B\n');

  const posted = [];
  let onMessage;
  calls.panelProvider.resolveWebviewView({
    webview: { options: {}, html: '', onDidReceiveMessage: (fn) => { onMessage = fn; return disposable; }, postMessage: (m) => { posted.push(m); return Promise.resolve(true); } },
    onDidChangeVisibleTextEditors: event(), onDidChangeVisibility: event(), onDidDispose: event(), visible: true, badge: undefined,
  });
  calls.commands.get('agentReview.refresh')();
  await onMessage({ type: 'ready' });
  const cps = posted.filter((m) => m.type === 'state').pop().checkpoints.list;
  const first = cps.find((c) => c.prompt === 'first message'), second = cps.find((c) => c.prompt === 'second message');
  assert.ok(first && second);

  const filesOf = async (id) => { await onMessage({ type: 'cpFiles', id }); return posted.filter((m) => m.type === 'cpFiles' && m.id === id).pop().files; };
  const two = await filesOf(second.id);
  assert.deepStrictEqual(two.map((x) => [x.name, x.added, x.removed, x.created, x.available]),
    [['msg-a.c', 1, 1, false, true], ['msg-b.c', 1, 0, true, true]], 'only what that message changed');
  const one = await filesOf(first.id);
  assert.deepStrictEqual(one.map((x) => [x.name, x.added, x.removed]), [['msg-a.c', 1, 0]]);

  // Clicking a file: a diff of that message's change alone, both sides read-only (not files on disk).
  calls.executed.length = 0;
  await onMessage({ type: 'openCpFile', id: second.id, path: a });
  const diff = calls.executed.find((c) => c[0] === 'vscode.diff');
  assert.ok(diff, 'opened');
  assert.strictEqual(diff[1].scheme, 'agentreview-turn');
  assert.strictEqual(diff[2].scheme, 'agentreview-turn');
  assert.match(diff[3], /^msg-a\.c — “second message”$/);
  const content = (u) => calls.providers['agentreview-turn'].provideTextDocumentContent(u);
  assert.strictEqual(content(diff[1]), 'A0\nA1\n', 'before the second message, not before the first');
  assert.strictEqual(content(diff[2]), 'A2\nA1\n');

  // Only files of a shown checkpoint, and only that message's files.
  calls.executed.length = 0;
  await onMessage({ type: 'openCpFile', id: first.id, path: b });
  await onMessage({ type: 'openCpFile', id: 'nope', path: a });
  assert.ok(!calls.executed.some((c) => c[0] === 'vscode.diff'));
  assert.deepStrictEqual(await filesOf('nope'), []);
  assert.strictEqual(content(Uri.file(b).with({ scheme: 'agentreview-turn', query: `${first.id}.after` })), '');
});

test('when Claude Code rewinds its own edits, the files its shell commands changed since are offered back too', async () => {
  const turns = require('../lib/turns');
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const a = path.join(workspace, 'cr-a.js');
  const sh = path.join(workspace, 'cr-sh.txt');
  fs.writeFileSync(a, 'A0\n'); fs.writeFileSync(sh, 'S0\n');
  await tick();
  turns.start('rs', 'claude', workspace, 'edit and run');
  await tick();
  turns.noteBefore('rs', 'claude', a, 'A0\n', 'edit'); store.capture(a, 'rs'); await tick();
  fs.writeFileSync(a, 'A1\n'); store.rememberFile(a); turns.noteAfter('rs', a, 'A1\n');
  turns.noteBefore('rs', 'claude', sh, 'S0\n', 'shell'); fs.writeFileSync(sh, 'S1\n'); turns.noteAfter('rs', sh, 'S1\n');
  const r = store.read(a); store.write({ ...r, agentAt: 0 }); // the agent finished a while ago
  await tick();

  ext._forgetRewind();
  calls.info.length = 0;
  infoAnswer = 'Put Back';
  fs.writeFileSync(a, 'A0\n'); // Claude Code's rewind puts back its edit, not the command's change
  calls.commands.get('agentReview.refresh')();
  await new Promise((res) => setTimeout(res, 1200));
  assert.match(calls.info[0], /rewind to before “edit and run” didn't put back a file its shell commands changed: cr-sh\.txt/);
  assert.strictEqual(fs.readFileSync(sh, 'utf8'), 'S0\n', 'back to before the message');
  assert.strictEqual(fs.readFileSync(a, 'utf8'), 'A0\n');
});
