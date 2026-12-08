#!/bin/sh
# Keep or Undo: runs capture.js (next to this file) with Node.js, which need not be on the PATH:
# 1. `node` on the PATH;
# 2. else the Node.js that VS Code (or a fork) ships with its server, in dev containers, over SSH and in WSL;
# 3. else VS Code itself, run as Node.js (ELECTRON_RUN_AS_NODE).
# With none of them it does nothing: the hook must never get in the agent's way.
dir=$(dirname "$0")
script="$dir/capture.js"
if command -v node >/dev/null 2>&1; then exec node "$script"; fi
for n in "$HOME"/.vscode-server/cli/servers/*/server/node "$HOME"/.vscode-server/bin/*/node \
  "$HOME"/.vscode-server-insiders/cli/servers/*/server/node "$HOME"/.vscode-server-insiders/bin/*/node \
  "$HOME"/.vscodium-server/bin/*/node "$HOME"/.cursor-server/cli/servers/*/server/node "$HOME"/.cursor-server/bin/*/node \
  "$HOME"/.windsurf-server/bin/*/node; do
  if [ -x "$n" ]; then exec "$n" "$script"; fi
done
for e in "/Applications/Visual Studio Code.app/Contents/MacOS/Electron" "/Applications/Visual Studio Code.app/Contents/MacOS/Code" \
  /usr/share/code/code /usr/lib/code/code /snap/code/current/usr/share/code/code /opt/visual-studio-code/code; do
  if [ -x "$e" ]; then ELECTRON_RUN_AS_NODE=1; export ELECTRON_RUN_AS_NODE; exec "$e" "$script"; fi
done
cat >/dev/null
exit 0
