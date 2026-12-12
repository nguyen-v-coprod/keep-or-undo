# Changelog

## 0.5.4

- **What one message changed:** a row in the Checkpoints list unfolds into the files its message changed, with `+added -removed` for that message alone, and a file opens a read-only diff of that message's change (the Files list shows every pending change from all messages). For this the hooks now also save the content the agent left each file with, next to the content from before the message (the extension updates its copy of the hooks by itself on start). Older messages show their diff when that content can still be found.

## 0.5.3

- **Shorter flash when a file opens as its review:** VS Code opens a file as a plain editor first and the extension swaps it for the review. Since 0.5.2 the swap waited for the next 40 ms check after the editor showed; it now happens the moment VS Code reports the editor.

## 0.5.2

- **Search results open at the line found:** clicking a result in the Search view (or Go to Definition, a link with a line) on a file with changes to review opened its review at the first change instead. The review now opens where the file was opened. Opened at the top (from the Explorer), it still starts at the first change.

## 0.5.1

- **Scrollbar marks, for real:** 0.5.0 drew them only in an editor with a tab column, and VS Code gives none to the editor inside a diff, so they never showed in the review. The review is now recognised by the review tab in front, which also keeps the ‹ › file arrows on a review whose changes are all decided.

## 0.5.0

- **Changes marked in the scrollbar again:** with `forceInlineDiff` on, the review diff has no strip of its own by the scrollbar, and since 0.4.5 the extension drew nothing there either. New lines are now marked green and removed lines red in the review's scrollbar (left lane), without colouring the lines a second time.
- **No stray green after Keep File:** the review stays open after its last change is kept or undone, until you look elsewhere. What you typed there meanwhile showed as green lines with no Undo / Keep, until the file was reopened. With nothing left to review, the review now compares the file with itself, so your own edits show no difference.

## 0.4.9

- **Filter the list:** a box above the changed files takes globs and words like VS Code's "files to include" (`src/**`, `*.{c,h}`, `!test/**`, `spi`), and an **Outside** toggle hides or shows files outside the workspace. The ‹ › file arrows, the `File n of m` count, **Review**, **Keep All** and **Undo All** follow what the list shows; hidden files stay under review. Kept per workspace.
- Turning `agentReview.includeOutsideWorkspace` off or on now updates the list straight away.
- **Undo / Keep right under the green:** when lines were added (or removed) next to lines just like them (`}`, blank lines, `// ---`, ` *`), the review picked a different place for the block than VS Code's diff, so the links could sit a few lines below the green. It now places the block the same way VS Code does, where the indentation at its edges is lowest.

## 0.4.7

- **Normal hover back:** hovering a change no longer shows an Undo / Keep box over the language's own hover; the links under the change and the bar in the gutter already do this. The box only stands in when both are turned off.
- **Shorter file tooltip:** hovering a file in the list shows only its path, without the "(new file)", "(outside the workspace)" and agent notes.

## 0.4.6

- **The green stays under the Undo / Keep hover:** the hover covered the whole change with the theme's hover highlight, which is opaque in most dark themes, so the lines lost their green while it was shown. It now highlights nothing.

## 0.4.5

- **Two-tone green, the rest of it:** 0.4.4 kept the review's colours out of single-file diff editors only. In a multi-file diff (Source Control's **View All Changes**, a review of several files) they were still painted on top of the diff's own green. The review's green and red now go only on a file's plain editor tab, and nowhere else.

## 0.4.4

- **Files a script generates are seen even when the shell sits in another repository:** a command was only checked in the repository of the folder its shell was in. When Claude's shell was in a submodule and it ran `cd /project && python3 generate.py`, the files generated in the project were missed. Commands are now checked in every repository they can reach: the shell's, the folders they `cd` into, the project folder, the repository above a submodule and its submodules. Only the first gets the line-ending scan, so the others add one `git status` each.
- **Shell commands Claude runs in the background are covered:** Claude Code reports a background command (`run_in_background`) as soon as it starts, so its changes were missed, and the next command then took them as the starting point. Its changes are now recorded at the session's next edit, shell command or message, for up to an hour after it started.
- **No more two-tone green:** a file with agent changes opened in a diff editor that isn't the review (Source Control, Claude Code's diff, the Timeline) got the review's green on top of that diff's own, which marks other lines, so some lines showed a double layer. The review's colours now stay out of other diff editors.

## 0.4.3

- **The changed files and the checkpoints fold like a dropdown:** click the chevron next to **Files** or **Checkpoints** (each shows its count). The panel remembers which ones are folded.

## 0.4.2

- **Files outside the workspace, like Cursor:** files an agent session working in this window changed elsewhere (a git worktree such as `.claude/worktrees/…`, a temp folder) are now listed and can be reviewed, kept, undone and restored. They are tagged with where they are, and Undo All names them before it acts. A session counts as this window's when it changed a file in the workspace or was started there; other sessions' files outside the workspace are still never shown or written. Setting `agentReview.includeOutsideWorkspace` (default on).
  When the worktree or temp folder is removed later, its files leave the list (not shown as deleted), and Restore doesn't bring them back.
  Edits made with the agent's edit tools are tracked anywhere. Changes made by shell commands are seen only inside a git repository, which a worktree is but a temp folder usually isn't.

## 0.4.1

- **Works in dev containers (and over SSH, in WSL) without Node.js installed:** on macOS and Linux the hook now runs through `capture.sh`, which uses `node` from the PATH, else the Node.js that VS Code's server ships, else VS Code itself. Before, a container without Node.js recorded nothing. Hook entries from earlier versions are updated in place, without asking.

## 0.4.0

- **Checkpoints, like Cursor's Restore checkpoint:** a Checkpoints list under the changed files, one row per message you sent. **Restore** puts every file the agent changed from that message on back to how it was before it: edits undone, created files deleted (to the trash), deleted files back, shell commands included in Git repositories. **Redo Restore** reverses it. The agent hears about it at your next message. Commands **Restore Checkpoint…** and **Redo Restore**; setting `agentReview.checkpoints`. Claude Code and Codex.
- **Claude Code's rewind now covers shell commands:** when the extension sees a rewind, it offers to put back the files Claude's shell commands changed since that message (setting `agentReview.completeRewind`: ask, always, never). Rewinds are now noticed even when nothing had been kept or undone.

## 0.3.0 (hardened fork of 0.2.1)

Security hardening; the review engine is unchanged.

- **New identity, so it can sit next to the original:** published as **Keep or Undo** (`nguyen-v.keep-or-undo`). Commands, settings, views and context keys are now `agentReview.*` (were `agentChangeReview.*`, shared with Change-by-Change Review); settings under the old names are not carried over.

- **One-click setup:** at start the extension finds Claude Code and Codex (their VS Code extensions, `~/.claude`, `~/.codex`) and offers **Set Up** for those not set up yet, naming the files it changes; **Details…** lists every entry. Installing an agent later brings the offer back. A newer hook copy is put in place without asking when it adds no hook entries.
- **The agent hears about your review:** at your next message the Claude Code and Codex hooks (`UserPromptSubmit`, new) tell the session that made a change which changes you kept or undid, with the undone lines, so it doesn't redo a rejected change. Taken-back decisions aren't sent. Setting `agentReview.tellAgent` (default on). Records now keep every session that edited a file.
- Hooks are opt-in: new commands **Set Up Agent Hooks…** (shows every change and asks) and **Remove Agent Hooks**. `manageHook` / `manageCodexHook` default to off. A hook copy that differs from the shipped files is reported instead of silently replaced.
- Removed the Claude Code rule file, the Codex `AGENTS.md` section, both Stop hooks, and the `filesChangedList` / `codexFilesChangedList` settings.
- Data moved to `~/.agent-change-review` with `0700` dirs and `0600` files; unresolved records expire after 30 days; leftovers (stale snapshots, temp files, invalid records) are pruned; the folder is deleted on uninstall.
- Sensitive files (`.env*`, keys, credentials, `~/.ssh`, …) are never copied.
- Git runs with `core.fsmonitor=false`, every filter driver emptied, and `--ignore-submodules=all`; files with a `filter` attribute are skipped in shell capture.
- Records are validated against the hash of their path; Accept / Reject only act on files in the window's workspace.
- The hook command shell-quotes its path.
- Tests (`node test/run.js`) and a dependency-free packager (`node scripts/package.js`).
- **Rewind support:** each file under review keeps a short history of (content, review state). When a file goes back to an earlier content without an agent editing it (Claude Code's rewind, a checkpoint restore), its review returns to how it was at that time: pending changes come back as pending, reviewed ones stay reviewed. New `PostToolUse` hook entries (Claude Code Edit/Write, Codex `apply_patch`) note each edit's result.
- **Cursor-style look:** the Agent Changes panel is a Cursor-like file list (`N Files`, Undo All / Keep All as plain text, Review as a grey pill, `+added -removed` per file, hover Undo / Keep); each change gets **Undo Ctrl+N · Keep Ctrl+Y** right under it; wording is Keep / Undo throughout; Cursor-style title-bar buttons (`‹ › Undo File Keep File`) with `Change 1 of 3 · File 2 of 5` in the status bar, and Ctrl+Enter keeps the file. New default keymap `cursor` (Ctrl+Y / Ctrl+N while the cursor is in a change), F7 / Shift+F7 for next / previous change, and Ctrl+Z / Ctrl+Shift+Z in the panel take back / redo decisions: nothing day to day needs a Ctrl+K chord. The comment-thread bars now default to the plain-editor mode only (`inlineBar: auto`), so the Comments panel no longer fills up.
- Fixed: undoing a Reject (Ctrl+K Ctrl+Z) left the file unsaved, so VS Code kept asking "Save changes?" while the extension swapped tabs. Undo/redo now save, and tabs with unsaved changes are never swapped.

## Upstream history

## 0.2.1 - 2026-11-19

- Clarify Claude Code and Codex compatibility in the Marketplace description and README.
- Add a comparison of supported edits and setup steps for both agents.
- Use plain hyphens in the release notes.

## 0.2.0 - 2026-11-08

- Combine Claude Code and Codex capture in one extension and one **Agent Change** panel. Preserve the existing Marketplace identity and shortcuts.
- Capture Codex patches and shell edits, preserve a shared original when both agents edit a file, and label each file with its capture sources.
- Add separate Codex hook management and Files changed settings, preserve existing configuration and require Codex’s own hook trust review.
- Serialize simultaneous baseline captures and isolate each agent’s turn and shell identifiers.
- Capture Claude Code’s PowerShell tool (Windows) like its Bash tool, including commands that fail. Start a new Claude Code session after updating.
- Read Codex patches as leniently as Codex does (whitespace around the markers, a `<<'EOF'` heredoc around the patch). Capture a patch Codex applies from a shell command (`apply_patch <<'EOF'`, optionally after `cd`) before it runs, outside Git too.
- Shell capture keeps each file’s own line endings (LF, CRLF or mixed). An LF file committed under `core.autocrlf` was recorded with CRLF, so every line showed as changed. Only the kind of line ending of an unchanged file is stored before a command, not its text. If Git can’t list line endings within 3 seconds, the repository falls back to checkout’s line endings for a day.


## 0.1.3 - 2026-11-08

- Rewrite the extension README around installation, reviewing changes, shortcuts, settings, and troubleshooting.
- Move contributor build and test instructions into the repository-only development guide, keeping them out of the extension package.

## 0.1.2 - 2026-11-07

- Keep the independent **Change-by-Change Review** name and clarify the publisher's lack of affiliation with Anthropic. Rename branded review UI to **Pending Changes** and **Changes to review**.
- Use slate, blue and teal for the original Diff Card icon instead of the earlier Claude-inspired palette.
- Exclude local assistant configuration and device-driver backups from the extension package.

## 0.1.1 - 2026-11-04 (untested build)

- Windows / Linux: Accept / Reject the change under the cursor with **Alt+Y / Alt+N** (were Ctrl+K Ctrl+Y / Ctrl+K N), and every change in the file with **Alt+Enter / Alt+Backspace** (were Ctrl+K Ctrl+Enter / Ctrl+K Ctrl+Backspace). Alt+Enter still selects all Find matches while the Find box is open and still runs a Jupyter cell in a cell file; Alt+Backspace still closes an open change box. macOS keeps ⌃⌘Y / ⌃⌘N and ⌘K ⌘⏎ / ⌘K ⌘⌫, since Option plus a letter types a character and Option+Backspace deletes a word there.

- The Claude Code hook now comes with the extension: it is set up when the extension starts (a message says so) and its copy is refreshed after an update, so there's no terminal step. Uninstalling the extension removes it again at VS Code's next restart, leaving everything else in Claude Code's settings as it was. `node ~/.claude-review/hook/uninstall.js` removes it by hand. New setting `agentChangeReview.manageHook` (on by default) to manage the hook yourself.
- The Claude's Changes tab shows how many files wait for review and never opens by itself.
- Claude also ends such a reply with a **Files changed** list of clickable file links, through a rule the extension writes to `~/.claude/rules/change-by-change-review.md` and deletes when it is uninstalled. New setting `agentChangeReview.filesChangedList` (on by default). If Claude ends a reply without the list, the hook has Claude add it, once; otherwise the hook prints nothing.

- Add the existing GitHub origin to extension metadata and exclude the nested README-only checkout from packaging.
- Preserve a failed editor launch as a failure even if a test results file exists. Source inspection only; tests deferred pending approval.

## 0.1.0 - 2026-11-04

- Finalize the selected Diff Card logo in the Claude-inspired cream and terracotta palette, with SVG source and a 256 px PNG extension icon.
- Match the review panel icon to the Diff Card silhouette using the editor's theme color.
- Copyright in `LICENSE` and the manifest's `author` name Smith Pateliya.
- Windows: a Bash command that changes one line of a CRLF file now shows one change. With Git for Windows' default `core.autocrlf`, the whole file showed as changed, and Reject wrote it back with LF endings. The text before the command is now git's as checkout writes it (`git cat-file --filters`).
- Windows: saving a file's original no longer fails now and then while the extension is reading it. Windows refused the rename with `EPERM`, and that edit never showed for review. The write is now retried for up to a second.
- Windows / Linux: next / previous change moved to **Ctrl+K Alt+Down / Ctrl+K Alt+Up**. Ctrl+K Ctrl+Down / Up are VS Code's own Focus Editor Group Below / Above. macOS keeps ⌃⌥↓ / ⌃⌥↑.
- Windows / Linux: in a file under review, Ctrl+Y and Ctrl+Shift+Z both redo through the review history. One of them used to go straight to the editor's redo, which can't redo an Accept.
- Every shortcut now lists its macOS and Windows key in the manifest, with the Linux key as the default.
- A change that only removes lines has its bar on top of the removed lines (it used to sit under the line after the removal). The bar starts closed like every other, so nothing pops open; its Accept / Reject links show under the red lines, where VS Code draws every link.
- Windows: the red (before) side of the review diff gets the right language for files VS Code recognises by name (`Dockerfile`, `.gitignore`) or in folders with a dot in the name.
- Tests run on Windows and Linux: the integration run finds VS Code in its default Windows and Linux install folders, and starts it with `--no-sandbox` on Linux. New unit tests cover the CRLF case, the retried write and the keys on each platform. README and `docs/Flows.md` have the Windows and Linux setup and flows.
- Development: F5 configurations (**Run Extension**, **Extension Tests** in a separate profile), a GitHub Actions workflow on macOS, Ubuntu and Windows, and the demo runs on Windows and Linux too.
- Renamed to **Change-by-Change Review** (extension ID `smithp.change-by-change-review`; commands and settings stay `agentChangeReview.*`). The hook and its data stay in `~/.claude-review`, so a hook you already registered keeps working. Uninstall the old `claude-change-review` and `agent-change-review` builds.
- ⌘Z / ⌘⇧Z in a file under review walk through one history: your typing and your Accept / Reject decisions, newest first. Undoing a decision brings its change back with its Accept / Reject buttons, and pressing again reaches the decision before it. Before, ⌘Z undid an Accept only right after it. Redo is Ctrl+Y on Windows.
- ⌘Z / Ctrl+Z never takes back Claude's edit. When Claude edits a file you have open, VS Code reloads it and puts the reload on the editor's undo history. Any undo that would take it back is put straight back, whether it comes from the keyboard, Edit > Undo or a held key. Only Accept and Reject decide Claude's changes. Your own typing and your Accept / Reject decisions can still be undone.
- A finished file no longer comes back into review unless you undo a Reject. Your own typing and undo, a `git pull`, a formatter or a second VS Code window used to reopen it. The changes they made were then shown as Claude's.
- A file that is put back to its original, by Claude or by hand, now finishes its review. Before, it stayed under review forever.
- ⌘Z right after **Accept file** now undoes the Accept in the inline review too. Swapping the review tab for the plain editor used to drop that.
- **Reject file** on an open file that Claude created now takes it out of review. Undoing the Reject recreates the file.
- Windows: paths from Claude Code (`C:\…`) and from VS Code (`c:\…`) now find the same record.
- The extension's own writes are tracked per file. A Reject being saved in one file no longer hides Claude's edit to another file from the undo protection.
- The bar under each change (Accept / Reject and the old lines) now shows in the inline review too, closed to an icon in the left gutter; click the icon to open it. New defaults: `inlineBar: always`, `expandBar: false`.
- If the extension under its old name (Claude Change Review) is still running in the window, a warning offers **Reload Window**. Uninstalling doesn't unload it, and two copies break each other's reviews.
- Fixed: ⌘Z didn't undo your own typing in a file under review. The first keystroke in a saved file was taken for a reload from disk, so it was protected like Claude's edit. A reload is now recognised by the document matching the file on disk.
- An undone or redone decision can no longer delete the file's saved original.
- Changes Claude makes through its Bash tool (scripts, `sed`, generators) are reviewed too, in a git repository. Before each command the hook notes every file that differs from git; after it, each file the command changed gets its original saved. Before, only Edit / Write changes were reviewed, so files Claude edited with scripts never showed. `node hook/install.js` sets up the hooks.
- MIT licence.
- A **Claude's Changes** tab in the bottom panel lists every file under review and each change, with Accept / Reject on each row.
- Accept / Reject links above every change, plus Accept file / Reject file at the top of the file.
- Accept / Reject in the hover on a change.
- After a decision the cursor moves to the next change. A status-bar navigator shows the current change, previous / next, and Accept file / Reject file.
- New command: Snapshot this file, to review your own edits from that point.
- Default keys chosen so that none of them is a VS Code default keybinding. The test suite checks this.
- A file with changes opens as VS Code's inline diff, with old lines in red above and new lines in green below. When every change is decided, the file goes back to the plain editor.
- A record is no longer deleted when the file matches it. The hook writes the record just before Claude's edit lands, and batched edits used to lose the first edit.
- Undo / redo of Accept and Reject.
- First version: a hook records the file before Claude's first edit, and the extension shows Accept / Reject for each change.
