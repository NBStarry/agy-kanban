#!/bin/sh
# Install or update agy-kanban into Antigravity's global plugin directory.
#   ./install.sh          clean copy (default; re-run to update)
#   ./install.sh --link   symlink this checkout (development)
# Never edits ~/.gemini/config/config.json: Antigravity discovers the plugin automatically.
set -eu

src=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
name=agy-kanban
plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
dest="$plugins_dir/$name"
mode=copy

for arg in "$@"; do
  case "$arg" in
    --link) mode=link ;;
    --copy) mode=copy ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' "warning: 'node' not found on PATH; the MCP server and hooks need Node.js 20+." >&2
elif [ "$(node -p 'Number(process.versions.node.split(".")[0]) >= 20' 2>/dev/null)" != true ]; then
  printf '%s\n' "warning: Node.js 20+ recommended (found $(node --version))." >&2
fi

mkdir -p "$plugins_dir"

if [ -e "$dest" ] || [ -L "$dest" ]; then
  if [ "$(cd "$dest" 2>/dev/null && pwd -P || true)" = "$(cd "$src" && pwd -P)" ] && [ "$mode" = copy ] && [ ! -L "$dest" ]; then
    printf '%s\n' "Source and destination are the same directory: $dest" >&2; exit 1
  fi
  rm -rf "$dest"
fi

if [ "$mode" = link ]; then
  ln -s "$src" "$dest"
  printf 'Linked %s -> %s\n' "$dest" "$src"
else
  mkdir -p "$dest"
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --delete --exclude '.git' --exclude 'node_modules' --exclude '.DS_Store' --exclude 'tests' "$src/" "$dest/"
  else
    (cd "$src" && tar cf - --exclude .git --exclude node_modules --exclude .DS_Store --exclude tests .) | (cd "$dest" && tar xf -)
  fi
  chmod +x "$dest/install.sh" "$dest/uninstall.sh" 2>/dev/null || true
  printf 'Installed %s (copy)\n' "$dest"
fi

cat <<'MSG'
Done. Antigravity discovers the plugin automatically (no restart needed for rules/skills/hooks).
- Board UI: sidebar → Plugins → 需求看板, or open sidecar://agy-kanban/board/ from chat.
- After updating, restart the "agy-kanban_board" MCP server and the board sidecar from Settings to load new code.
Data lives in ~/.gemini/antigravity/plugin_data/agy-kanban/ and is kept across updates.
MSG
