#!/bin/sh
# Remove agy-kanban from Antigravity's global plugin directory.
#   ./uninstall.sh           remove the plugin, keep board data
#   ./uninstall.sh --purge   also delete board data (store.json, activity log)
set -eu

name=agy-kanban
plugins_dir="${AGY_PLUGINS_DIR:-$HOME/.gemini/config/plugins}"
dest="$plugins_dir/$name"
data_dir="${AGY_KANBAN_DATA_DIR:-$HOME/.gemini/antigravity/plugin_data/$name}"
purge=0

for arg in "$@"; do
  case "$arg" in
    --purge) purge=1 ;;
    -h|--help) sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) printf 'Unknown option: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

if [ -L "$dest" ]; then
  rm -f "$dest"; printf 'Removed symlink %s\n' "$dest"
elif [ -d "$dest" ]; then
  rm -rf "$dest"; printf 'Removed %s\n' "$dest"
else
  printf 'Not installed: %s\n' "$dest"
fi

if [ "$purge" = 1 ]; then
  rm -rf "$data_dir"; printf 'Deleted board data %s\n' "$data_dir"
else
  printf 'Board data kept at %s (use --purge to delete).\n' "$data_dir"
fi
