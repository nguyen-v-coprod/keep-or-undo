# Keep or Undo

**Review Claude Code and Codex edits in VS Code, change by change, the way Cursor does it.**

When Claude Code or Codex edits your files, see the old lines in red and the new lines in green, right in the file. **Keep** the changes you want and **Undo** the rest: one change at a time, a whole file, or everything at once. At your next message the agent hears what you undid, so it doesn't make the same change again.

## Get started

1. Install **Keep or Undo** from the Extensions view (Marketplace or Open VSX).
2. Click **Set Up** in the notification that appears. It names the agents it found (Claude Code, Codex or both) and the files it will change; **Details…** shows every hook entry first.
3. Claude Code: start a new session (or run `/hooks`). Codex: restart it and trust the new hooks in `/hooks` or **Settings > Hooks**.
4. Let the agent edit something. Pick a file in the **Agent Changes** list (under the Claude Code chat when that is in the side bar) and Keep or Undo.

Missed the notification? Run **Keep or Undo: Set Up Agent Hooks…** from the Command Palette. Installing Claude Code or Codex later brings the offer back for that agent. **Remove Agent Hooks** takes the entries out again at any time.

## Requirements

- VS Code **1.94 or later** (or a VS Code-based editor that installs from Open VSX).
- Claude Code, Codex, or both.
- Node.js to run the hook, a small Node script. On macOS and Linux none needs to be installed: the hook uses `node` from the `PATH` if there is one, else the Node.js that VS Code's server ships (dev containers, SSH, WSL), else VS Code itself. On Windows, Node.js on the `PATH` where your agent runs (`node --version`).
- Shell-command capture needs a Git repository. Edits made with Claude Code's edit tools or Codex's `apply_patch` are captured anywhere.
- A shell command is checked in every repository it can reach: the one its shell is in, the folders it `cd`s into, the agent's project folder, the repository those are submodules of, and that repository's submodules. Files git ignores (build folders) are not captured from shell commands.

If you used **Change-by-Change Review** (publisher `smithp`), uninstall it and restart VS Code first: both would capture the same edits.

## Review your changes

The look follows Cursor:

- **Agent Changes panel** (bottom panel; drag it to a sidebar if you prefer): `N Files` with **Undo All**, **Keep All** and **Review**, then one row per file with its icon, name and `+added -removed` lines. Click a row to open its review; hover it for **Undo** / **Keep** on that file. A file name is shown alone, or as `folder/…/name` when several files share it. Under the header, a filter box like VS Code's "files to include": `src/**`, `*.c`, `src/*.{c,h}`, terms separated by commas, `!` to leave matches out (`*.c, !test/**`); a term without `* ? [ {` is looked for anywhere in the path (`drivers/`, `spi`). Next to it, **Outside** shows or hides files outside the workspace (worktrees, temp folders). The list, the ‹ › file arrows, `File n of m`, **Review**, **Keep All** and **Undo All** only see the files shown; the others stay under review. The filter is kept per workspace; Esc clears it.
- **In the editor's title bar**: `‹ › Undo File Keep File`: previous / next file with changes, then Undo / Keep for the whole file; the status bar shows where you are (`Change 1 of 3 · File 2 of 5`).
- **In the file**: old lines in red above the new lines in green (one-column review diff), and **Undo Ctrl+N · Keep Ctrl+Y** right under each change.

Keep leaves the current text and marks the change reviewed. Undo puts the original lines back and saves the file. When every change in a file is decided, the file leaves the list. The panel tooltip says which agent made a file's changes (Claude Code, Codex, or both).

Differences from Cursor that VS Code imposes: extensions can't float buttons inside the editor, so Undo / Keep are a link row under each change rather than a box at its bottom-right corner; title-bar buttons can't show changing text, so the `1 of 3` / `2 of 5` counts are in the status bar, and VS Code shows at most 7 extension buttons there (Claude Code uses 2), so there are ‹ › file arrows but no ⌃ ⌄ change arrows (F7 / Shift+F7 move between changes); and the review is a diff tab rather than the plain editor (set `openAs` to `highlights` to stay in the plain editor; old lines then show in the bar in the gutter).

The Command Palette has the rest under **Keep or Undo**: Keep / Undo all changes in all files, Review next file, Review in inline diff, Open as plain editor, Snapshot this file (review your own edits from now on), Refresh, Set Up / Remove Agent Hooks.

### Keyboard shortcuts

Default keymap `cursor`:

| Action | Windows / Linux | macOS |
|---|---|---|
| Keep change (cursor in the change) | Ctrl+Y (or Alt+Y) | Cmd+Y (or Ctrl+Cmd+Y) |
| Undo change (cursor in the change) | Ctrl+N (or Alt+N) | Cmd+N (or Ctrl+Cmd+N) |
| Keep file | Ctrl+Enter (or Alt+Enter) | Cmd+Enter (or Cmd+K, Cmd+Enter) |
| Undo file | Alt+Backspace | Cmd+K, Cmd+Backspace |
| Next / previous change | F7 / Shift+F7 (or Ctrl+K, Alt+Down / Alt+Up) | F7 / Shift+F7 (or Ctrl+Alt+Down / Ctrl+Alt+Up) |
| Next / previous file | the ‹ › arrows in the editor's title bar, or click it in the Agent Changes panel | same |
| Take back / redo a Keep or Undo (and your typing) in the current file | Ctrl+Z / Ctrl+Shift+Z | Cmd+Z / Cmd+Shift+Z |
| Take back / redo the newest decision, from the Agent Changes panel | Ctrl+Z / Ctrl+Shift+Z | Cmd+Z / Cmd+Shift+Z |
| Same, from anywhere | Ctrl+K, Ctrl+Z / Ctrl+K, Ctrl+Shift+Z | Ctrl+Cmd+Z / Ctrl+Cmd+Shift+Z |

No shortcut you need day to day starts with Ctrl+K: after each Keep / Undo the cursor moves to the next change on its own, and Ctrl+Z takes a decision back, including one made from the panel (Keep All, a row's Undo) when you press it in one of those files or in the panel. Ctrl+Y / Ctrl+N only act while the cursor is inside a pending change, and Ctrl+Enter only in a file with pending changes; elsewhere they keep their usual meaning (Redo, New File, Insert Line Below). `keymap: "chords"` drops them and keeps only the Alt / chord keys.

### Undo and redo

In a file under review, Ctrl+Z / Ctrl+Shift+Z step through your typing and your Keep / Undo decisions in order; taking back a decision brings the change back for review. The agent's edit itself is never undone by Ctrl+Z: only Keep / Undo decide it.

## What the agent hears about your review

When you send your next message, the hook (`UserPromptSubmit`, in Claude Code and in Codex) tells the session that made a change which of its changes you kept or undid since its last turn. For an Undo it includes the lines the agent wrote that you removed and what is there now, plus "treat undone changes as rejected: don't make them again unless asked". Without this, the agent only notices an Undo as "the file changed" and may make the same change again.

- Only the session(s) whose edits are in that file's review are told, each decision once.
- A decision you take back (Ctrl+Z) before your next message, or that a rewind undoes, is not sent. If Claude was already told about an Undo you then take back, it is told the change is back.
- Decisions are kept for a day in `~/.agent-change-review/decisions` (private, like the baselines); a note is at most about 6 KB.
- Off with `agentReview.tellAgent: false`: nothing is recorded or sent.

## Rewinding

Claude Code's rewind (and other checkpoint restores) puts files back without going through the agent's tools, so no hook sees it. The extension keeps a short history of each reviewed file's states (content hash + review state). When a file goes back to a content it had before, while no agent is editing it, its review goes back to how it was at that time:

- changes that were still pending then show up as pending again;
- changes you had already accepted or rejected by then stay decided;
- a file Claude created after that point is deleted by the rewind and drops out of the list.
- Keep / Undo decisions taken after that point are undone on **every** file, not only those the rewind put back: a file whose content the rewind didn't touch gets the review it had then (e.g. two prompts, Keep All, rewind one prompt: the first prompt's changes are pending again in every file). Saving a file back to an earlier content yourself only resets that file.

A change to a content never seen before (a `git pull`, your own edits elsewhere) is left alone.

**Shell commands.** Claude Code's rewind only puts back what its edit tools changed: files a command created, deleted or rewrote stay as they are. When the extension sees a rewind (a file Claude edited goes back to an earlier version), it finds the message the rewind went back to and offers to put back what Claude's shell commands changed since then too: **Put Back**, **Always** (no more asking; setting `agentReview.completeRewind`) or **Not Now**. Files changed since by you or another tool, and files with unsaved edits, are left alone. A rewind over messages that only ran shell commands changes no file, so nothing reveals it: use **Restore** in the Checkpoints list instead.

## Checkpoints

Like Cursor's **Restore checkpoint**: the **Checkpoints** list under the changed files has a row for each message you sent (its first words, how many files the agent changed, how long ago). **Restore** on a row puts every file that agent session changed from that message on back to how it was just before it:

- edited files get their earlier content back;
- files created since are deleted (to the trash), files deleted since come back;
- shell commands are included in Git repositories (in other folders, files a command creates are still deleted, but files it rewrites can't be put back);
- a dialog lists every file first, and which ones you (or another tool) changed since, whose changes would be lost; files with unsaved edits are left alone.

**What a message changed.** Click a row (or press Enter on it) to unfold the files its message changed, with `+added -removed` lines for that message alone. Clicking a file opens a read-only diff of that message's change to it (titled with the message's first words), whereas a file in the Files list shows every pending change from all messages. These diffs have no Undo / Keep: keeping is about the file as it is now, and undoing one message's change under later ones would be a merge. Use **Restore** to go back to before a message. Messages saved by a hook older than 0.5.4 only kept a fingerprint of the content the agent left; their diffs show when that content can still be found (the next message's starting point, or the file as it is now), else the file is greyed out.

**Redo Restore** (in the list, or the notification) puts everything back as it was before the restore. With `tellAgent` on, the agent hears at your next message that the files were restored to before that message, and should read them again. Also in the Command Palette: **Keep or Undo: Restore Checkpoint…** and **Redo Restore**. Works for Claude Code and Codex.

The hooks save the files' contents for this (before each message, and as the agent left them): privately in `~/.agent-change-review/turns`, each content stored once, kept for 14 days (100 messages per session). Sensitive, binary and very large files are never saved. Turn it off with `agentReview.checkpoints`.

## Settings

Open Settings and search for **Keep or Undo**.

| Setting | Default | What it controls |
|---|---|---|
| `agentReview.openAs` | `inlineDiff` | Open pending files as an inline diff. `highlights` keeps the normal editor with change markers. |
| `agentReview.forceInlineDiff` | `true` | When a review opens, set VS Code's diff editor to one column, with one column of line numbers, no revert arrows in the gutter, no wide strip by the scrollbar and the code lined up with the plain editor, and turn on diff CodeLens (so the Undo / Keep links show under each change). VS Code's diff editor reads these layout options without listing them, so this extension registers `diffEditor.hideOriginalLineNumbers`, `diffEditor.renderOverviewRuler` and `diffEditor.lineDecorationsWidth` to be able to set them. These are global VS Code settings, so Git diffs become one column too. Turn off to keep your own diff layout (then use the gutter bar or shortcuts). |
| `agentReview.cursorColors` | `true` | Cursor's diff colours: flat green new lines, flat red old lines, brighter Undo / Keep links. VS Code only takes colours from `workbench.colorCustomizations`, so they are added there under your current theme's name, never over a colour you set. They apply to every diff editor and every CodeLens. Turn off to remove exactly what was added. |
| `agentReview.panelLocation` | `besideClaude` | Where the Agent Changes list goes: under Claude Code's chat in the side bar, like Cursor (run **Claude Code: Open in Side Bar** to have the chat there), or `bottomPanel`. While Claude Code opens as an editor tab, or without Claude Code, it is in the bottom panel. You can also drag it anywhere; VS Code remembers. |
| `agentReview.checkpoints` | `true` | Save the files' states before each message, for **Restore** in the Checkpoints list (see *Checkpoints*). Off: nothing is saved and the list is hidden. |
| `agentReview.includeOutsideWorkspace` | `true` | Also list files outside the workspace (a git worktree, a temp folder) that an agent session working in this window changed. |
| `agentReview.completeRewind` | `ask` | After Claude Code's rewind, also put back what its shell commands changed since: `ask`, `always` or `never`. |
| `agentReview.tellAgent` | `true` | At your next message, tell Claude Code or Codex which of its changes you kept or undid (see *What the agent hears about your review*). |
| `agentReview.codeLens` | `true` | Show Undo / Keep links under each change. With these and `inlineBar` off, Undo / Keep show on hover instead. |
| `agentReview.inlineBar` | `auto` | Show a change bar behind a gutter icon. `auto`: only in the plain editor; `never`: hidden. |
| `agentReview.expandBar` | `false` | Open change bars automatically. |
| `agentReview.autoAdvance` | `true` | Move to the next change after a decision. |
| `agentReview.keymap` | `cursor` | `cursor`: Ctrl+Y / Ctrl+N in a change, like Cursor. `chords`: Alt / chord keys only. `single`: macOS Cmd+Y / Cmd+N and Cmd+Enter / Cmd+Backspace in a review. |
| `agentReview.manageHook` | `false` | Keep the Claude Code hook installed and current without asking. |
| `agentReview.manageCodexHook` | `false` | Keep the Codex hook installed and current without asking (Codex still asks you to trust it). |

## The hooks

**Claude Code** (`~/.claude/settings.json`, or `CLAUDE_CONFIG_DIR`): `PreToolUse` and `PostToolUse` for Edit / Write / MultiEdit / NotebookEdit / Bash / PowerShell, `PostToolUseFailure` for Bash / PowerShell, and `UserPromptSubmit` (see below). No Stop hook.

**Codex** (`$CODEX_HOME/hooks.json`, default `~/.codex/hooks.json`): `PreToolUse` and `PostToolUse` for `apply_patch` and Bash, and `UserPromptSubmit` (see *What the agent hears*). No Stop hook, `config.toml` and `AGENTS.md` untouched.

Each settings file is backed up as `.bak` before it changes. The hook runs a copy in `~/.agent-change-review/hook/` (Codex: `…/codex/hook/`), so it keeps working, and can be removed, if the extension is gone.

By hand (prints the plan; add `--yes` to apply):

```sh
node hook/install.js
node hook/codex/install.js
```

## Where it comes from

A security-hardened fork of [Change-by-Change Review](https://marketplace.visualstudio.com/items?itemName=SmithP.change-by-change-review) 0.2.1 by Smith Pateliya (MIT). The review engine (diffing, decisions, undo) comes from it. What changed is how it hooks into your agents, what it stores, a Cursor-style look, rewind support and telling the agent about your review.

### What's different from the original

| Area | Original 0.2.1 | This fork |
|---|---|---|
| Source | Linked source repo returns 404 | Public, with tests; the `.vsix` is built from it |
| Agent hooks | Written into `~/.claude/settings.json` and `~/.codex/hooks.json` on every VS Code start, without asking | **Opt-in, one click.** At start it finds Claude Code and Codex and offers to set them up, naming the files it will change; *Details…* / *Set Up Agent Hooks…* lists every entry first. Later versions update the hook copy in `~/.agent-change-review` by themselves, and ask before adding any new hook entry |
| Agent instructions | Adds `~/.claude/rules/change-by-change-review.md` and a section in Codex's global `AGENTS.md`; a Stop hook makes the agent continue its reply | No rules, no instructions, no Stop hook. The one thing added to the agent's context is, at your next message, which of its changes you kept or undid (`tellAgent`, below); off with one setting |
| Stored copies | `~/.claude-review/`, default permissions (often world-readable), unresolved copies kept forever, left behind on uninstall | `~/.agent-change-review/`, dirs `0700` / files `0600`, unresolved copies dropped after 30 days, folder deleted on uninstall |
| Secrets | `.env`, keys etc. copied like any file (shell snapshots include every untracked file) | `.env*`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `credentials`, `~/.ssh/…` and similar are never copied |
| Git | `git status` / `cat-file --filters` in the agent's folder can run a repo's `core.fsmonitor` or filter-driver programs | fsmonitor forced off, every filter driver emptied, submodules skipped; files with a `filter` attribute (LFS, git-crypt) are left out of review |
| Undo scope | Undo All (upstream: Reject All) acts on every record on the machine; a planted record could point it at any path | Files in this window's workspace (or open in it), plus files elsewhere changed by an agent session working in it; records whose name doesn't match their path's hash are ignored |
| Hook command | `node "<path>"` (no escaping) | Shell-quoted path; on macOS / Linux it finds a Node.js itself, so it works in dev containers without one installed |

## Data and limits

- Saved originals hold full file contents, in `~/.agent-change-review/baselines/` (`0700` / `0600`). Completed reviews are dropped after 7 days, unfinished ones after 30.
- Checkpoints hold the contents of files before each message and as the agent left them, and the first words of each message, in `~/.agent-change-review/turns/` (`0700` / `0600`), for 14 days.
- Sensitive files (see `SENSITIVE_NAMES` / `SENSITIVE_DIRS` in `lib/store.js`) are never copied, so an agent's edits to them can't be reviewed here: use `git diff`.
- Files with a Git `filter` attribute (Git LFS, git-crypt) are not captured from shell commands.
- A shell command Claude Code runs in the background (`run_in_background`) is reported as soon as it starts. Its changes are recorded at that session's next hook event instead (its next edit or shell command, or your next message), for up to an hour after it started. What it changes after the session's last event, or more than an hour after it started, is not recorded.
- Text files only; binary files and files over 5 MB are skipped. Shell capture skips Git-ignored files and has a 50 MiB budget for files that already differ from Git.
- A window shows, and can accept or reject, files in its workspace folders (or open in its editors), and, like Cursor, every other file changed by an agent session working in it: a session that changed a file in the workspace or was started there. Files in a git worktree or a temp folder are tagged with where they are (`worktree fix-bug`, `temp`). Undo All names them before it acts. Setting `agentReview.includeOutsideWorkspace` turns this off. Files other sessions changed outside the workspace are never shown or written. When such a worktree or temp folder is removed, its files leave the list and Restore skips them. Outside a git repository (most temp folders), only the agent's edit tools are tracked, not its shell commands.
- `CHANGE_REVIEW_DIR` moves the store (set it for VS Code and both agents, and install the hooks by hand).

## Uninstall

Uninstall the extension and restart VS Code: its uninstall step removes both hooks and deletes `~/.agent-change-review`. If that didn't run:

```sh
node ~/.agent-change-review/hook/uninstall.js
node ~/.agent-change-review/codex/hook/uninstall.js
rm -rf ~/.agent-change-review
```

## Development

```sh
node test/run.js          # unit + smoke tests, each with a throwaway HOME
node scripts/package.js   # dist/*.vsix and its SHA-256, built with the system zip (no npm download)
code --install-extension dist/keep-or-undo-<version>.vsix
```

Releases are packaged and published with the official tools (see [PUBLISHING.md](PUBLISHING.md)).

## License

MIT. Original work © 2026 Smith Pateliya; modifications © 2026 coprod. See [LICENSE.txt](LICENSE.txt). Not affiliated with Anthropic, OpenAI or Cursor.
